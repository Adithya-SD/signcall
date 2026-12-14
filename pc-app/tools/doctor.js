/**
 * Checks whether this machine can run GestureOS, and says in plain words what
 * to do about anything that is missing.
 *
 *   npm run doctor
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const DIM = '\x1b[90m';
const RESET = '\x1b[0m';

const results = [];
function report(ok, name, detail, fix) {
  results.push({ ok, name, detail, fix });
  const mark = ok === true ? `${GREEN}ok  ${RESET}` : ok === 'warn' ? `${YELLOW}note${RESET}` : `${RED}fail${RESET}`;
  console.log(`  ${mark}  ${name.padEnd(26)} ${DIM}${detail}${RESET}`);
  if (fix) console.log(`        ${YELLOW}→ ${fix}${RESET}`);
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '0.0.0.0');
  });
}

console.log('\n  GestureOS system check\n');

/* Node */
const major = Number(process.versions.node.split('.')[0]);
report(major >= 18, 'Node.js', `v${process.versions.node}`,
  major >= 18 ? null : 'Install Node.js 18 or newer from nodejs.org, then run npm install again.');

/* Dependencies */
const deps = ['express', 'ws', 'qrcode'];
const missing = deps.filter((d) => !fs.existsSync(path.join(ROOT, 'node_modules', d)));
report(missing.length === 0, 'Dependencies',
  missing.length ? `missing: ${missing.join(', ')}` : `${deps.length} packages present`,
  missing.length ? 'Run: npm install' : null);

/* ffmpeg — only needed for IP/CCTV cameras */
let ffmpeg = null;
for (const bin of [process.env.FFMPEG_PATH, 'ffmpeg'].filter(Boolean)) {
  try {
    const { stdout } = await run(bin, ['-version'], { timeout: 8000 });
    ffmpeg = { bin, version: stdout.split('\n')[0].replace('ffmpeg version ', '').split(' ')[0] };
    break;
  } catch { /* keep looking */ }
}
if (!ffmpeg) {
  try {
    const mod = await import('ffmpeg-static');
    if (mod.default && fs.existsSync(mod.default)) ffmpeg = { bin: 'ffmpeg-static', version: 'bundled' };
  } catch { /* not installed */ }
}
report(ffmpeg ? true : 'warn', 'ffmpeg (IP cameras)',
  ffmpeg ? `${ffmpeg.version} via ${ffmpeg.bin}` : 'not found',
  ffmpeg ? null : 'Webcams still work. For CCTV/IP cameras, install ffmpeg (ffmpeg.org) or run: npm install ffmpeg-static');

/* Offline recognition files */
const vendorDir = path.join(ROOT, 'public', 'vendor', 'tasks-vision');
const vendored = fs.existsSync(path.join(vendorDir, 'hand_landmarker.task'))
  && fs.existsSync(path.join(vendorDir, 'vision_bundle.mjs'))
  && fs.existsSync(path.join(vendorDir, 'wasm'));
report(vendored ? true : 'warn', 'Recognition files',
  vendored ? 'stored locally, works offline' : 'will be fetched from the internet',
  vendored ? null : 'Optional: run "npm run vendor" to make GestureOS work with no internet.');

/* Port */
const port = Number(process.env.PORT || 8080);
const free = await portFree(port);
// "Port in use" almost always means GestureOS is simply already running, which
// is not a problem at all — so check before calling it one.
let alreadyOurs = false;
if (!free) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    alreadyOurs = res.ok && (await res.json()).ok === true;
  } catch { /* something else has the port */ }
}
report(free || alreadyOurs ? true : false, `Port ${port}`,
  alreadyOurs ? 'GestureOS is already running here' : free ? 'available' : 'used by something else',
  free || alreadyOurs ? null
    : `Another program is on port ${port}. Set PORT=8090 in your .env file, or stop that program.`);

/* Network addresses — this is what the phone will connect to */
const addresses = [];
for (const entries of Object.values(os.networkInterfaces())) {
  for (const entry of entries || []) {
    if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
  }
}
report(addresses.length > 0, 'Network address',
  addresses.length ? addresses.map((a) => `http://${a}:${port}`).join('  ') : 'no network connection found',
  addresses.length ? null : 'Connect this computer to wifi or ethernet so other devices can reach it.');

/* Browser notifications on phones need a secure origin. The Android app does
   not: it posts real notifications itself. */
const httpsOn = /^(1|true|yes|on)$/i.test(process.env.HTTPS || '');
const suppliedCert = !!(process.env.SSL_CERT && process.env.SSL_KEY);
report(httpsOn || suppliedCert ? true : 'warn', 'Browser notifications on phones',
  suppliedCert ? 'HTTPS with your certificate'
    : httpsOn ? 'HTTPS on'
      : 'this computer only (no HTTPS)',
  httpsOn || suppliedCert ? null
    : 'Fine with the Android app. For a phone using only a browser, set HTTPS=1 in .env.');

/* Security posture */
const hasToken = !!process.env.GESTUREOS_TOKEN;
report(hasToken ? true : 'warn', 'Access password',
  hasToken ? 'set' : 'not set',
  hasToken ? null : 'Fine on a home or ward network. Set GESTUREOS_TOKEN in .env before exposing this server to the internet.');

/* USB road */
const { findAdb } = await import('../server/usb.js');
const adb = findAdb();
report(adb ? true : 'warn', 'USB road (adb)', adb ? `found: ${adb}` : 'adb not found',
  adb ? null : 'Optional. Install Android platform-tools to page phones over a USB cable with no Wi-Fi.');

/* Summary */
const failed = results.filter((r) => r.ok === false);
console.log('');
if (failed.length === 0) {
  console.log(`  ${GREEN}Ready to run.${RESET}  Start it with:  npm start\n`);
} else {
  console.log(`  ${RED}${failed.length} problem(s) to fix first:${RESET}`);
  for (const r of failed) console.log(`    · ${r.name}: ${r.fix || r.detail}`);
  console.log('');
  process.exit(1);
}
