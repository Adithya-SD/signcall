/**
 * Copies the hand-tracking runtime into public/vendor so GestureOS works with
 * no internet connection at all.
 *
 * Hospital networks block CDNs, and a ward monitor that stops recognising
 * gestures because jsdelivr is unreachable is not acceptable. Run this once on
 * a machine that does have internet; after that the whole app is self-hosted.
 *
 *   npm run vendor
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'public', 'vendor', 'tasks-vision');
const PKG = path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision');
const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const WASM_FILES = [
  'vision_wasm_internal.js',
  'vision_wasm_internal.wasm',
  'vision_wasm_nosimd_internal.js',
  'vision_wasm_nosimd_internal.wasm',
];

function human(bytes) {
  return bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
}

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
  return fs.statSync(dest).size;
}

async function copyOrDownload(relative, destDir) {
  const dest = path.join(destDir, path.basename(relative));
  const local = path.join(PKG, relative);
  if (fs.existsSync(local)) {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(local, dest);
    return { size: fs.statSync(dest).size, from: 'node_modules' };
  }
  return { size: await download(`${CDN}/${relative}`, dest), from: 'cdn' };
}

async function main() {
  console.log('\n  Vendoring the hand-tracking runtime…\n');
  fs.mkdirSync(path.join(TARGET, 'wasm'), { recursive: true });

  let total = 0;
  const step = async (label, fn) => {
    process.stdout.write(`  ${label.padEnd(38)}`);
    try {
      const { size, from } = await fn();
      total += size;
      console.log(`ok  ${human(size).padStart(8)}  (${from})`);
    } catch (err) {
      console.log('FAILED');
      throw err;
    }
  };

  await step('vision_bundle.mjs', () => copyOrDownload('vision_bundle.mjs', TARGET));
  for (const file of WASM_FILES) {
    await step(`wasm/${file}`, () => copyOrDownload(`wasm/${file}`, path.join(TARGET, 'wasm')));
  }
  await step('hand_landmarker.task', async () => ({
    size: await download(MODEL_URL, path.join(TARGET, 'hand_landmarker.task')),
    from: 'google',
  }));

  console.log(`\n  Done — ${human(total)} in public/vendor/tasks-vision.`);
  console.log('  GestureOS will now run with no internet connection.\n');
}

main().catch((err) => {
  console.error(`\n  Could not vendor the runtime: ${err.message}`);
  console.error('  GestureOS still works — it will load these files from the internet instead.\n');
  process.exit(1);
});
