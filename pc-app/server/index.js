/**
 * The ward computer.
 *
 * Serves the three screens, runs the ward hub that the Wi-Fi and USB roads end
 * at, opens the USB road for every phone plugged in, and answers discovery so
 * phones find it without an address. Optionally bridges IP / CCTV cameras.
 *
 * It is never on the path of the internet road: that one runs browser to
 * browser through the PeerJS broker, so a ward with no ward computer at all
 * still works, just without the two local roads.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';

import { config, tokenOk, ensureFfmpeg, PUBLIC_DIR } from './config.js';
import { logger } from './log.js';
import { getStream, dropStream, streamStatus, stopAllStreams, snapshot } from './bridge.js';
import { listCameras, getCamera, addCamera, updateCamera, removeCamera, ephemeralCamera } from './cameras.js';
import { resolveTls } from './tls.js';
import { startDiscovery } from './discover.js';
import { createHub } from './hub.js';
import { startUsb, USB_PORT } from './usb.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const log = logger('server');
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

/* ------------------------------------------------------------------ *
 * Recognition files: the vendored copy when present (works with no
 * internet), the public CDN otherwise.
 * ------------------------------------------------------------------ */
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor', 'tasks-vision');
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';

function visionSources() {
  const local = ['vision_bundle.mjs', 'wasm', 'hand_landmarker.task'].every((f) => fs.existsSync(path.join(VENDOR_DIR, f)));
  return {
    offline: local,
    bundle: local ? '/vendor/tasks-vision/vision_bundle.mjs' : `${CDN}/vision_bundle.mjs`,
    wasm: local ? '/vendor/tasks-vision/wasm' : `${CDN}/wasm`,
    model: local
      ? '/vendor/tasks-vision/hand_landmarker.task'
      : 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
  };
}

/* ------------------------------------------------------------------ *
 * Auth: one shared token, enforced only when configured. Guards the
 * camera API; the ward link is protected by its own encryption.
 * ------------------------------------------------------------------ */
function suppliedToken(req) {
  return req.get('x-gestureos-token')
    || (typeof req.query.token === 'string' ? req.query.token : '')
    || (typeof req.body?.token === 'string' ? req.body.token : '');
}

function requireToken(req, res, next) {
  if (tokenOk(suppliedToken(req))) return next();
  res.status(401).json({ error: 'This server needs its access password.' });
}

function localAddresses() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * API
 * ------------------------------------------------------------------ */
let scheme = 'http';
let port = config.port;
let usb = null;
const hub = createHub({ log: logger('hub') });

app.get('/api/config', (req, res) => {
  res.json({
    app: 'gestureos',
    version: VERSION,
    // The page is usually opened on localhost, but a pairing QR has to point
    // somewhere a phone can actually reach.
    addresses: localAddresses().map((ip) => `${scheme}://${ip}:${port}`),
    secure: scheme === 'https',
    authRequired: !!config.token,
    ffmpeg: { available: !!config.ffmpegPath, source: config.ffmpegSource },
    vision: visionSources(),
    roads: { usb: usb?.adb ? usb.devices().length : null, hub: hub.stats() },
  });
});

app.get('/api/health', (req, res) => {
  // Named, so a probe can tell a GestureOS server from anything else on the port.
  res.json({ ok: true, app: 'gestureos', version: VERSION, uptime: Math.round(process.uptime()) });
});

app.get('/api/cameras', requireToken, (req, res) => {
  res.json({ cameras: listCameras().map((c) => ({ ...c, stream: streamStatus(c.id) })), ffmpeg: !!config.ffmpegPath });
});

app.post('/api/cameras', requireToken, (req, res) => {
  try { res.status(201).json({ camera: addCamera(req.body || {}) }); } catch (err) { res.status(400).json({ error: err.message }); }
});

app.patch('/api/cameras/:id', requireToken, (req, res) => {
  try {
    const camera = updateCamera(req.params.id, req.body || {});
    if (!camera) return res.status(404).json({ error: 'No such camera.' });
    res.json({ camera });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/cameras/:id', requireToken, (req, res) => {
  dropStream(req.params.id);
  if (!removeCamera(req.params.id)) return res.status(404).json({ error: 'No such camera.' });
  res.json({ ok: true });
});

/** One still, for "Test camera" before committing to a stream. */
app.post('/api/cameras/test', requireToken, async (req, res) => {
  try {
    const camera = req.body?.id ? getCamera(req.body.id) : ephemeralCamera(req.body || {});
    if (!camera) return res.status(404).json({ error: 'No such camera.' });
    const jpeg = await snapshot(camera);
    res.json({ ok: true, image: `data:image/jpeg;base64,${jpeg.toString('base64')}` });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 512);
  if (!text) return res.status(400).send('missing text');
  try {
    const svg = await QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, color: { dark: '#0b1220', light: '#ffffff' } });
    res.type('image/svg+xml').set('cache-control', 'public, max-age=300').send(svg);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ------------------------------------------------------------------ *
 * Static files, gzipped in memory (keyed on mtime, so an edited file is
 * never served stale). Only files under public/ are eligible.
 * ------------------------------------------------------------------ */
const GZIPPABLE = new Set(['.js', '.mjs', '.css', '.html', '.json', '.svg', '.webmanifest']);
const gzipped = new Map();

app.use((req, res, next) => {
  if ((req.method !== 'GET' && req.method !== 'HEAD') || !String(req.headers['accept-encoding'] || '').includes('gzip')) return next();
  let rel;
  try { rel = decodeURIComponent(req.path === '/' ? '/index.html' : req.path); } catch { return next(); }
  if (!GZIPPABLE.has(path.extname(rel).toLowerCase())) return next();
  const abs = path.join(PUBLIC_DIR, rel);
  if (!abs.startsWith(PUBLIC_DIR + path.sep)) return next();
  let stat;
  try { stat = fs.statSync(abs); } catch { return next(); }
  if (!stat.isFile()) return next();
  let hit = gzipped.get(abs);
  if (!hit || hit.mtimeMs !== stat.mtimeMs) {
    hit = { body: zlib.gzipSync(fs.readFileSync(abs), { level: 9 }), mtimeMs: stat.mtimeMs };
    gzipped.set(abs, hit);
  }
  res.type(rel.endsWith('.webmanifest') ? 'application/manifest+json' : path.extname(rel));
  res.set({ 'content-encoding': 'gzip', vary: 'accept-encoding', 'cache-control': 'no-cache' });
  res.end(req.method === 'HEAD' ? undefined : hit.body);
});

app.use(express.static(PUBLIC_DIR, {
  extensions: ['html'],
  setHeaders(res, file) {
    // The model and wasm are large and immutable; everything else stays fresh.
    const immutable = file.endsWith('.task') || file.includes(`${path.sep}wasm${path.sep}`);
    res.set('cache-control', immutable ? 'public, max-age=604800' : 'no-cache');
  },
}));

app.use((req, res) => res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'), (err) => {
  if (err) res.status(404).type('text/plain').send('Not found');
}));

/* ------------------------------------------------------------------ *
 * Sockets: /link is the ward hub, /bridge carries IP-camera frames.
 * ------------------------------------------------------------------ */
let tls = null;
try {
  tls = await resolveTls();
} catch (err) {
  process.stderr.write(`\n  HTTPS could not start: ${err.message}\n\n`);
  process.exit(1);
}
scheme = tls ? 'https' : 'http';
const server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, app) : http.createServer(app);
const bridgeWss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

bridgeWss.on('connection', (socket, req, camera) => {
  const stream = getStream(camera);
  stream.subscribe(socket);
  socket.on('close', () => stream.unsubscribe(socket));
  socket.on('error', () => stream.unsubscribe(socket));
  socket.on('message', (data, isBinary) => {
    if (isBinary) return;
    try { if (JSON.parse(data.toString()).type === 'ping') socket.send(JSON.stringify({ type: 'pong' })); } catch { /* ignore */ }
  });
});

server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return socket.destroy(); }

  if (url.pathname === '/link') return hub.handleUpgrade(req, socket, head);

  if (url.pathname === '/bridge') {
    if (!tokenOk(url.searchParams.get('token'))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
    const camera = getCamera(url.searchParams.get('camera') || '');
    if (!camera) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      return socket.destroy();
    }
    return bridgeWss.handleUpgrade(req, socket, head, (ws) => bridgeWss.emit('connection', ws, req, camera));
  }

  socket.destroy();
});

/* ------------------------------------------------------------------ *
 * Boot
 * ------------------------------------------------------------------ */
await ensureFfmpeg();

/** Take the configured port, or the next free one: a busy 8080 is common. */
function listen(wanted, attempt = 0) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      if (err.code === 'EADDRINUSE' && attempt < 9) resolve(listen(wanted + 1, attempt + 1));
      else reject(err);
    };
    const onListening = () => { server.off('error', onError); resolve(wanted); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(wanted, config.host);
  });
}

try {
  port = await listen(config.port);
} catch (err) {
  const why = err.code === 'EADDRINUSE' ? `ports ${config.port}-${config.port + 9} are all in use`
    : err.code === 'EACCES' ? `not allowed to use port ${config.port}; try one above 1024` : err.message;
  process.stderr.write(`\n  GestureOS could not start: ${why}.\n\n`);
  process.exit(1);
}

const discovery = startDiscovery({ port, scheme });
usb = startUsb({ port, log: logger('usb') });

const vision = visionSources();
const lines = ['', `  GestureOS ${VERSION} is running.`, '', `  On this computer:  ${scheme}://localhost:${port}`];
for (const ip of localAddresses()) lines.push(`  On your network:   ${scheme}://${ip}:${port}`);
if (port !== config.port) lines.push(`  (port ${config.port} was busy)`);
lines.push(
  '',
  '  Roads to the nurses:',
  `    USB       ${usb.adb ? `on - phones plugged in reach this hub on their port ${USB_PORT}` : 'off - adb not found'}`,
  `    Wi-Fi     on - ward hub at ${scheme === 'https' ? 'wss' : 'ws'}://<this computer>:${port}/link`,
  '    Internet  in every browser and app, through the PeerJS broker',
  '',
  `  Recognition files: ${vision.offline ? 'local (works offline)' : 'from the internet (run: npm run vendor)'}`,
  `  Camera bridge:     ${config.ffmpegPath ? `ready (${config.ffmpegSource} ffmpeg)` : 'off - ffmpeg not found, webcams only'}`,
  `  Access password:   ${config.token ? 'on' : 'off'}`,
  `  Connection:        ${tls ? `HTTPS${tls.supplied ? ' (your certificate)' : ' (self-signed)'}` : 'HTTP'}`,
  '',
);
process.stdout.write(lines.join('\n') + '\n');

function shutdown(signal) {
  log.info(`${signal} received, shutting down`);
  stopAllStreams();
  discovery.close();
  usb.close();
  hub.close();
  for (const ws of bridgeWss.clients) { try { ws.close(1001, 'server shutting down'); } catch { /* gone */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error('unhandled rejection', { error: String(err) }));
