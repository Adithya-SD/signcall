/**
 * Installs a built app onto every phone plugged in over USB.
 *
 *   npm run apk:install              the Nurse app
 *   npm run apk:install -- --bedside the Bedside app
 *
 * Separate from the build, so a failed install never looks like a failed
 * build, and so the usual problems (no phone, phone locked, USB debugging off)
 * each get a plain answer instead of an adb error code.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findAdb, readyDevices } from '../server/usb.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const which = process.argv.includes('--bedside') ? 'Bedside' : 'Nurse';
const APK = path.join(ROOT, '..', 'release', `GestureOS-${which}.apk`);

function die(message, fix) {
  process.stderr.write(`\n  \x1b[31m${message}\x1b[0m\n${fix ? `\n  ${fix}\n` : ''}\n`);
  process.exit(1);
}

if (!fs.existsSync(APK)) die(`There is no ${path.basename(APK)} yet.`, 'Run this first:  npm run apk');
const adb = findAdb();
if (!adb) die('adb was not found.', 'It comes with the Android SDK platform-tools. Or copy the APK to the phone and open it there.');

const listed = spawnSync(adb, ['devices'], { encoding: 'utf8' }).stdout || '';
const ready = readyDevices(listed);
if (!ready.length) {
  if (/\tunauthorized/.test(listed)) die('The phone is connected but has not allowed this computer.', 'Unlock it and tap "Allow" on the USB debugging prompt, then run this again.');
  die('No phone is connected.', `Turn on USB debugging (Settings > About phone > tap "Build number" 7 times, then Developer options), plug in, run again.\n  Or copy release/${path.basename(APK)} across and open it there.`);
}

// One phone can be listed twice: by its USB serial and again over a network
// tunnel (adb tcpip, a FreeWatch debug tunnel). Install once per phone, over
// the cable when there is one; installing through a tunnel can drop it.
const phones = new Map();
for (const serial of [...ready].sort((a, b) => a.includes(':') - b.includes(':'))) {
  const id = (spawnSync(adb, ['-s', serial, 'shell', 'getprop', 'ro.serialno'], { encoding: 'utf8', timeout: 8000 }).stdout || '').trim() || serial;
  if (!phones.has(id)) phones.set(id, serial);
}

let failed = 0;
for (const serial of phones.values()) {
  process.stdout.write(`\n  Installing GestureOS ${which} on ${serial}…\n`);
  // -r keeps the app's data (its ward); -d allows a same-version rebuild.
  const r = spawnSync(adb, ['-s', serial, 'install', '-r', '-d', APK], { stdio: 'inherit' });
  if (r.status !== 0) failed += 1;
}
if (failed) die('An install failed.', 'If it mentions signatures, an older build signed with another key is on the phone: uninstall it there and retry.');
process.stdout.write(`\n  \x1b[32mInstalled.\x1b[0m Open "GestureOS ${which}" and type the ward code.\n\n`);
