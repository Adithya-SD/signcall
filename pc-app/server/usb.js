/**
 * The USB road.
 *
 * A phone plugged into this computer with USB debugging on can reach the hub
 * down the cable, with no Wi-Fi at all: `adb reverse` makes a port on the phone
 * lead to this server. The app always dials the same phone-side port, so it
 * needs no address, and the cable wins the race whenever it is there.
 *
 * Nothing to set up. Every few seconds this asks adb which phones are attached
 * and (re)opens the tunnel for each one. Re-applying is cheap and idempotent,
 * and it is what brings the road back after a replug or an adb server restart,
 * both of which silently drop every reverse mapping.
 *
 * No adb on this machine is not an error: the USB road is just absent and the
 * other two carry on.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';

/** The port the app dials on the phone. Must match USB_PORT in public/js/core/link.js. */
export const USB_PORT = 41235;

const TICK_MS = 3000;
const REAPPLY_MS = 15_000;

function candidates() {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const out = [];
  if (process.env.ADB) out.push(process.env.ADB);
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    if (process.env[key]) out.push(path.join(process.env[key], 'platform-tools', exe));
  }
  if (process.platform === 'win32') out.push(path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', exe));
  else if (process.platform === 'darwin') out.push(path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', exe));
  else out.push(path.join(os.homedir(), 'Android', 'Sdk', 'platform-tools', exe));
  return out;
}

export function findAdb() {
  for (const file of candidates()) if (file && fs.existsSync(file)) return file;
  const onPath = spawnSync('adb', ['version'], { stdio: 'ignore', timeout: 5000 });
  return onPath.status === 0 ? 'adb' : null;
}

function run(adb, args) {
  return new Promise((resolve) => {
    execFile(adb, args, { timeout: 6000, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/** `adb devices` output → serials that are ready to talk. */
export function readyDevices(text) {
  return String(text || '')
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter(([serial, state]) => serial && state === 'device')
    .map(([serial]) => serial);
}

export function startUsb({ port, log }) {
  if (process.env.USB === '0') return { adb: false, devices: () => [], close() {} };
  const adb = findAdb();
  if (!adb) {
    log?.info('USB road off: adb not found (install Android platform-tools to page phones over the cable)');
    return { adb: false, devices: () => [], close() {} };
  }

  const open = new Map(); // serial -> last time the reverse was applied
  let busy = false;

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const listed = await run(adb, ['devices']);
      if (listed == null) return;
      const ready = readyDevices(listed);
      for (const serial of [...open.keys()]) {
        if (!ready.includes(serial)) { open.delete(serial); log?.info(`USB: ${serial} unplugged`); }
      }
      const now = Date.now();
      for (const serial of ready) {
        const last = open.get(serial);
        if (last && now - last < REAPPLY_MS) continue;
        const ok = await run(adb, ['-s', serial, 'reverse', `tcp:${USB_PORT}`, `tcp:${port}`]);
        if (ok == null) continue;
        if (!last) log?.info(`USB: road open to ${serial}`);
        open.set(serial, now);
      }
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, TICK_MS);
  timer.unref();
  tick();
  return { adb: true, devices: () => [...open.keys()], close: () => clearInterval(timer) };
}
