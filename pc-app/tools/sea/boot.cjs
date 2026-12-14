/**
 * The single-file Windows build starts here.
 *
 * A Node single executable runs one CommonJS entry point and can carry named
 * byte-string assets. The whole application — server, web pages, vendored
 * MediaPipe files, dependencies — is one such asset, packed by tools/pack.js.
 *
 * So the job here is small and has to be reliable: unpack once into a
 * per-version folder under the user's own AppData, reuse it on every later
 * run, then hand control to the ordinary server. Nothing downstream knows or
 * cares that it was launched from an executable.
 *
 * The unpack directory is named after a hash of the payload, which means a
 * newer build never reuses an older build's files, and an interrupted unpack
 * is never mistaken for a finished one — the ready marker is written last.
 */

'use strict';

const sea = require('node:sea');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const url = require('node:url');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

function fail(message, err) {
  process.stderr.write(`\nGestureOS could not start.\n${message}\n${err ? err.stack || err.message : ''}\n`);
  process.stderr.write('\nPress Enter to close. ');
  try { fs.readSync(0, Buffer.alloc(1), 0, 1, null); } catch { /* no console */ }
  process.exit(1);
}

/** Unpacks the archive format written by tools/pack.js. */
function unpack(raw, into) {
  if (raw.subarray(0, 4).toString('ascii') !== 'GOS1') throw new Error('the embedded application is corrupt');
  const idxLen = raw.readUInt32BE(4);
  const index = JSON.parse(raw.subarray(8, 8 + idxLen).toString('utf8'));
  const base = 8 + idxLen;
  const made = new Set();
  for (const entry of index) {
    const target = path.join(into, entry.p);
    const dir = path.dirname(target);
    if (!made.has(dir)) { fs.mkdirSync(dir, { recursive: true }); made.add(dir); }
    fs.writeFileSync(target, raw.subarray(base + entry.o, base + entry.o + entry.l));
  }
  return index.length;
}

let home;
try {
  const blob = Buffer.from(sea.getRawAsset('app.pack'));
  const stamp = crypto.createHash('sha256').update(blob).digest('hex').slice(0, 16);
  const store = path.join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || os.homedir(), 'GestureOS');
  home = path.join(store, `app-${stamp}`);
  const ready = path.join(home, '.ready');

  if (!fs.existsSync(ready)) {
    process.stdout.write('First run: unpacking GestureOS… ');
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    const count = unpack(zlib.brotliDecompressSync(blob), home);
    fs.writeFileSync(ready, new Date().toISOString());
    process.stdout.write(`${count} files.\n`);
  }

  // Settings live beside the executable, so they survive an upgrade and can be
  // edited without going near AppData. Copied in on every start, so an edit
  // takes effect on the next launch.
  const beside = path.join(path.dirname(process.execPath), 'gestureos.env');
  if (fs.existsSync(beside)) fs.copyFileSync(beside, path.join(home, '.env'));

  process.chdir(home);
} catch (err) {
  fail('The application files could not be unpacked. Check there is space free on the drive.', err);
}

/**
 * Where the server is about to be, worked out the same way the server itself
 * works it out: a real environment variable wins, then gestureos.env, then the
 * default. Read before start-up so the address can be printed as one plain
 * line and opened without waiting to be told.
 */
function endpoint() {
  const env = {};
  try {
    for (const raw of fs.readFileSync(path.join(home, '.env'), 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq > 0) env[line.slice(0, eq).trim()] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    }
  } catch { /* no settings file: defaults are fine */ }
  const pick = (k, d) => (process.env[k] !== undefined ? process.env[k] : env[k] !== undefined ? env[k] : d);
  const port = Number.parseInt(pick('PORT', '8080'), 10) || 8080;
  const https = /^(1|true|yes|on)$/i.test(String(pick('HTTPS', '0')));
  return { port, https };
}

/**
 * The port has to be free, and 8080 frequently is not.
 *
 * This is a double-clicked application, so "the port is busy, edit a file and
 * try again" is not an outcome anybody should get: the window closes before it
 * can even be read. Instead, take the next port that will actually bind and
 * say so. Nothing downstream cares which port it got — the pairing QR and the
 * printed addresses are both built from the server's own listener.
 */
function canBind(port) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '0.0.0.0', () => probe.close(() => resolve(true)));
  });
}

async function freePortFrom(first) {
  for (let port = first; port < first + 20; port += 1) {
    if (await canBind(port)) return port;
  }
  return first;
}

/** Opens the entry page once the server actually answers on it. */
function openWhenReady(target, port) {
  const started = Date.now();
  const tryOnce = () => {
    const net = require('node:net');
    const probe = net.connect({ host: '127.0.0.1', port }, () => {
      probe.destroy();
      // rundll32 rather than `cmd /c start`: start's first quoted argument is
      // a window title, so the URL has to be preceded by an empty one, and
      // spawn's own Windows quoting mangles that reliably enough that the
      // browser simply never opens. FileProtocolHandler takes the URL as-is.
      // Detached either way, so closing the browser leaves the server running.
      const { spawn } = require('node:child_process');
      const [cmd, args] = process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', target]]
        : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
      try {
        const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
        // Reported either way: a browser that silently fails to appear should
        // not leave the user guessing whether the address is even right.
        child.on('error', (e) => process.stdout.write(`\n  Could not open a browser (${e.message}).\n  Open ${target} yourself.\n`));
        child.on('spawn', () => process.stdout.write(`  Browser opened.\n`));
        child.unref();
      } catch { process.stdout.write(`\n  Could not open a browser. Open ${target} yourself.\n`); }
    });
    probe.on('error', () => {
      probe.destroy();
      if (Date.now() - started < 20000) setTimeout(tryOnce, 300);
    });
  };
  setTimeout(tryOnce, 300);
}

(async () => {
  const { port: wanted, https } = endpoint();
  const port = await freePortFrom(wanted);
  // The server reads PORT, so telling it here is what makes the chosen port
  // real — and it is then the port in the printed addresses and the QR.
  process.env.PORT = String(port);
  const target = `${https ? 'https' : 'http'}://localhost:${port}`;

  process.stdout.write(
    `\n  GestureOS\n\n` +
    (port === wanted ? '' : `  Port ${wanted} was busy, so this is on ${port} instead.\n`) +
    `  Port ${port}.  Opening ${target} in your browser…\n` +
    `  Leave this window open. Closing it stops GestureOS.\n`,
  );
  if (!/^(1|true|yes)$/i.test(String(process.env.GESTUREOS_NO_OPEN || ''))) openWhenReady(target, port);
  try {
    await import(url.pathToFileURL(path.join(home, 'server', 'index.js')).href);
  } catch (err) {
    fail('The server stopped during start-up.', err);
  }
})();
