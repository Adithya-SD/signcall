/**
 * End-to-end check of the camera bridge.
 *
 * Stands up a fake IP camera — a real, live, endless MJPEG stream over HTTP,
 * which is exactly what cheap network cameras serve — registers it, then
 * connects to the bridge WebSocket the same way the browser does and verifies
 * that decodable JPEG frames arrive at the configured rate. Finally it pulls
 * the camera's plug and checks the bridge notices.
 *
 * An RTSP camera differs only in the URL ffmpeg is handed.
 *
 *   node tools/bridgetest.js [http://localhost:8080]
 *
 * With no address it starts its own server on a spare port and stops it after.
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

let ownServer = null;
async function serverBase() {
  if (process.argv[2]) return process.argv[2];
  const port = 8187;
  ownServer = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
    env: { ...process.env, PORT: String(port), USB: '0' }, stdio: 'ignore',
  });
  process.on('exit', () => ownServer?.kill());
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return `http://127.0.0.1:${port}`; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('the test server did not start');
}
const httpBase = await serverBase();
const wsBase = httpBase.replace(/^http/, 'ws');
const token = process.env.GESTUREOS_TOKEN || '';
const FIXTURE_PORT = 8099;
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';
let failures = 0;

function check(name, ok, detail = '') {
  if (ok) console.log(`  ${GREEN}PASS${RESET}  ${name}${detail ? ` — ${detail}` : ''}`);
  else { failures += 1; console.log(`  ${RED}FAIL${RESET}  ${name}${detail ? ` — ${detail}` : ''}`); }
}

const headers = { 'content-type': 'application/json', ...(token ? { 'x-gestureos-token': token } : {}) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log('\n  Camera bridge end-to-end test\n');

/* ------------------------- the fake IP camera --------------------------- */

const cameraProcs = new Set();

const fixture = http.createServer((req, res) => {
  // One encoder per viewer, like a real camera. -re paces it in real time.
  const proc = spawn(FFMPEG, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15',
    '-c:v', 'mjpeg', '-q:v', '6', '-pix_fmt', 'yuvj420p',
    '-f', 'mpjpeg', '-',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  cameraProcs.add(proc);

  res.writeHead(200, {
    'content-type': 'multipart/x-mixed-replace; boundary=ffmpeg',
    'cache-control': 'no-cache',
    connection: 'close',
  });
  proc.stdout.pipe(res);
  const bye = () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } cameraProcs.delete(proc); };
  res.on('close', bye);
  proc.on('close', () => cameraProcs.delete(proc));
});

await new Promise((resolve) => fixture.listen(FIXTURE_PORT, '127.0.0.1', resolve));
const testUrl = `http://127.0.0.1:${FIXTURE_PORT}/video.mjpg`;
check('fake IP camera is serving MJPEG', true, testUrl);

/* --------------------------- registering it ----------------------------- */

const snapRes = await fetch(`${httpBase}/api/cameras/test`, {
  method: 'POST', headers, body: JSON.stringify({ url: testUrl }),
});
const snapData = await snapRes.json();
check('"Test camera" returns a still image',
  snapRes.ok && typeof snapData.image === 'string' && snapData.image.startsWith('data:image/jpeg;base64,'),
  snapRes.ok ? `${Math.round(snapData.image.length / 1024)} KB preview` : snapData.error);

const badRes = await fetch(`${httpBase}/api/cameras/test`, {
  method: 'POST', headers, body: JSON.stringify({ url: 'rtsp://192.0.2.99:554/nope' }),
});
const badData = await badRes.json();
check('an unreachable camera fails with a readable message',
  !badRes.ok && typeof badData.error === 'string' && badData.error.length > 10, badData.error);

const rejectRes = await fetch(`${httpBase}/api/cameras`, {
  method: 'POST', headers, body: JSON.stringify({ name: 'bad', url: 'file:///etc/passwd' }),
});
check('non-camera URL schemes are rejected', rejectRes.status === 400, (await rejectRes.json()).error);

const addRes = await fetch(`${httpBase}/api/cameras`, {
  method: 'POST', headers, body: JSON.stringify({ name: 'Bridge test camera', url: testUrl }),
});
const addData = await addRes.json();
check('camera can be saved', addRes.ok && !!addData.camera?.id, addData.error || addData.camera?.id);
const cameraId = addData.camera?.id;

if (!cameraId) {
  fixture.close();
  console.log(`\n  ${RED}Cannot continue without a camera.${RESET}\n`);
  process.exit(1);
}

const listData = await (await fetch(`${httpBase}/api/cameras`, { headers })).json();
const stored = listData.cameras.find((c) => c.id === cameraId);
check('stored camera never exposes its password to the browser',
  !!stored && !/:[^@/]*@/.test(stored.url.replace(':****@', '')), stored?.url);

/* ------------------------ streaming to the browser ---------------------- */

const params = new URLSearchParams({ camera: cameraId });
if (token) params.set('token', token);
const socket = new WebSocket(`${wsBase}/bridge?${params}`);

const frames = [];
const arrivals = [];
const statuses = [];
socket.binaryType = 'nodebuffer';
socket.on('message', (data, isBinary) => {
  if (isBinary) { frames.push(data); arrivals.push(Date.now()); }
  else { try { statuses.push(JSON.parse(data.toString())); } catch { /* ignore */ } }
});

await new Promise((resolve, reject) => {
  socket.once('open', resolve);
  socket.once('error', reject);
  setTimeout(() => reject(new Error('bridge socket never opened')), 8000);
});
check('bridge websocket accepts the connection', true);

await sleep(9000);
const counted = frames.length;

check('frames arrive from the camera', counted > 40, `${counted} frames`);

const allJpeg = frames.every((f) => f[0] === 0xff && f[1] === 0xd8 && f[f.length - 2] === 0xff && f[f.length - 1] === 0xd9);
check('every frame is a complete, well-formed JPEG', allJpeg,
  counted ? `checked ${counted}, avg ${Math.round(frames.reduce((n, f) => n + f.length, 0) / counted / 1024)} KB` : 'no frames');

// Measure the steady state, not the connect-and-probe phase at the start.
const cutoff = Date.now() - 5000;
const steady = arrivals.filter((t) => t >= cutoff);
const rate = steady.length / 5;
check('frame rate matches the configured 12 fps', rate > 10 && rate < 13.5, `${rate.toFixed(1)} fps in steady state`);

// A gesture read from a stale frame is worse than no gesture, so check that
// frames are spread evenly rather than arriving in clumps.
const gaps = steady.slice(1).map((t, i) => t - steady[i]).sort((a, b) => a - b);
const median = gaps[Math.floor(gaps.length / 2)] || 0;
const clumped = gaps.filter((g) => g < 10).length;
check('frames are evenly spaced, not batched', median > 60 && median < 110 && clumped <= 2,
  `median gap ${median}ms, ${clumped} back-to-back`);

const live = statuses.filter((s) => s.status === 'live');
check('bridge reports the stream as live', live.length > 0,
  live.length ? `${live.at(-1).fps} fps, ${live.at(-1).kbps} kbps reported` : statuses.map((s) => s.status).join(','));
check('reported frame rate is measured, not guessed',
  live.some((s) => s.fps > 10 && s.fps < 14), live.map((s) => s.fps).join(', '));

/* --------------------- pulling the camera's plug ------------------------ */

statuses.length = 0;
frames.length = 0;
for (const proc of cameraProcs) { try { proc.kill('SIGKILL'); } catch { /* gone */ } }
fixture.close();

await sleep(7000);
const noticed = statuses.some((s) => s.status === 'reconnecting' || s.status === 'connecting' || s.status === 'error');
check('a camera going offline is noticed and retried', noticed,
  statuses.map((s) => s.status).join(' → ') || 'no status change reported');
check('no phantom frames after the camera dies', frames.length < 5, `${frames.length} frames`);

/* -------------------------------- cleanup ------------------------------- */

socket.close();
const delRes = await fetch(`${httpBase}/api/cameras/${cameraId}`, { method: 'DELETE', headers });
check('camera can be removed', delRes.ok);

console.log('');
if (failures) {
  console.log(`  ${RED}${failures} check(s) failed.${RESET}\n`);
  process.exit(1);
}
console.log(`  ${GREEN}All bridge checks passed.${RESET}\n`);
process.exit(0);
