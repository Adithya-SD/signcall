/**
 * Packs the whole running application into one compressed blob.
 *
 * This exists so the Windows build can be a single file. A Node single
 * executable can carry named "assets", but only as opaque byte strings — it
 * has no idea what a folder is. So the app becomes one asset: an index of
 * every path, followed by the bytes, brotli-compressed.
 *
 * The format is deliberately trivial (magic, index length, index JSON, then
 * payload) because the only thing that ever reads it is boot.cjs, and a
 * hand-rolled twenty lines beats adding a zip dependency to the runtime.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Shipped verbatim. Everything the server reads at runtime lives here. */
const ROOTS = ['server', 'public', 'config', 'package.json'];

/**
 * Left out on purpose:
 *  - @mediapipe: the task files are already vendored under public/vendor,
 *    which is what the browser actually fetches. The npm copy is a duplicate.
 *  - esbuild / postject / @types: build-time only.
 *  - @noble: reaches the browser inside
 *    public/vendor/net.js, built once by tools/bundle.js. The server never
 *    imports them, so a second copy would be 3.7 MB of dead weight.
 *  - ffmpeg-static: an 80 MB binary for the buried IP-camera path. The server
 *    already reports "needs ffmpeg" when it is missing, so the common case
 *    should not pay for it.
 */
const SKIP = new Set([
  '@mediapipe', '@esbuild', 'esbuild', 'postject', '@types', 'ffmpeg-static',
  '@noble',
  '.package-lock.json', '.bin',
]);

/**
 * Files no runtime ever reads.
 *
 * Source maps are the bulk of it — a browser only fetches one when devtools
 * are open, and nothing in the server reads its own. The non-SIMD MediaPipe
 * build is the other: it is a 9 MB fallback for browsers without WebAssembly
 * SIMD, which every browser this runs on has had since 2021, and MediaPipe
 * only requests it when feature detection says SIMD is missing. Anyone on a
 * browser that old cannot run the recogniser at a usable frame rate anyway.
 */
const DROP = (rel) => rel.endsWith('.map') || rel.includes('nosimd');

function walk(abs, rel, out) {
  const st = fs.statSync(abs);
  if (st.isFile()) { out.push({ rel: rel.split(path.sep).join('/'), abs, size: st.size }); return; }
  if (!st.isDirectory()) return;
  for (const name of fs.readdirSync(abs)) {
    if (rel === 'node_modules' && SKIP.has(name)) continue;
    if (DROP(name)) continue;
    if (name === '.git' || name === 'node_modules' && rel.startsWith('node_modules')) continue;
    walk(path.join(abs, name), path.join(rel, name), out);
  }
}

export function pack() {
  const files = [];
  for (const r of ROOTS) {
    const abs = path.join(ROOT, r);
    if (fs.existsSync(abs)) walk(abs, r, files);
  }
  const nm = path.join(ROOT, 'node_modules');
  if (fs.existsSync(nm)) walk(nm, 'node_modules', files);

  const index = [];
  const chunks = [];
  let offset = 0;
  for (const f of files) {
    const buf = fs.readFileSync(f.abs);
    index.push({ p: f.rel, o: offset, l: buf.length });
    chunks.push(buf);
    offset += buf.length;
  }
  const idx = Buffer.from(JSON.stringify(index), 'utf8');
  const head = Buffer.alloc(8);
  head.write('GOS1', 0, 'ascii');
  head.writeUInt32BE(idx.length, 4);
  const raw = Buffer.concat([head, idx, ...chunks]);
  // Brotli rather than gzip: this is compressed once at build time and
  // decompressed once on a user's first run, so the slower compression costs
  // nothing anybody experiences and the file is several megabytes smaller.
  const blob = zlib.brotliCompressSync(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
  return { blob, files: index.length, bytes: raw.length };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const out = process.argv[2] || path.join(ROOT, 'tmp', 'app.pack');
  const { blob, files, bytes } = pack();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, blob);
  console.log(`packed ${files} files, ${(bytes / 1048576).toFixed(1)} MB raw → ${(blob.length / 1048576).toFixed(1)} MB compressed`);
  console.log(out);
}
