/**
 * Builds release/GestureOS.exe — one file, no Node install, no npm install.
 *
 *   npm run exe
 *
 * It is Node's own single-executable feature: take the node binary already on
 * this machine, staple a blob to it containing boot.cjs plus the packed
 * application, and flip the fuse that tells node to run the blob instead of
 * looking for a script on the command line.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pack } from './pack.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = path.join(ROOT, 'tmp');
const DIST = path.join(ROOT, '..', 'release');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const win = process.platform === 'win32';
const OUT = path.join(DIST, win ? 'GestureOS.exe' : 'GestureOS');

const step = (m) => process.stdout.write(`  ${m}\n`);

function run(cmd, args, label) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT });
  if (r.status !== 0) {
    process.stderr.write(`\n${label} failed:\n${r.stderr?.toString() || r.stdout?.toString() || ''}\n`);
    process.exit(1);
  }
  return r;
}

console.log('\nGestureOS · single-file build\n');

step('packing the application…');
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });
const { blob, files, bytes } = pack();
const packPath = path.join(TMP, 'app.pack');
fs.writeFileSync(packPath, blob);
step(`${files} files, ${(bytes / 1048576).toFixed(0)} MB → ${(blob.length / 1048576).toFixed(1)} MB`);

step('preparing the executable blob…');
const cfg = path.join(TMP, 'sea-config.json');
fs.writeFileSync(cfg, JSON.stringify({
  main: path.join('tools', 'sea', 'boot.cjs').split(path.sep).join('/'),
  output: path.join('tmp', 'sea-prep.blob').split(path.sep).join('/'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets: { 'app.pack': path.join('tmp', 'app.pack').split(path.sep).join('/') },
}, null, 2));
run(process.execPath, ['--experimental-sea-config', cfg], 'Building the blob');

step('copying the Node runtime…');
// The exe must not be running, and Windows keeps a lock on it if it is.
try { fs.rmSync(OUT, { force: true }); } catch {
  console.error(`\n${OUT} is in use. Close GestureOS and run this again.\n`);
  process.exit(1);
}
fs.copyFileSync(process.execPath, OUT);

step('injecting the application…');
const postject = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
run(process.execPath, [postject, OUT, 'NODE_SEA_BLOB', path.join(TMP, 'sea-prep.blob'), '--sentinel-fuse', FUSE], 'Injecting');

// A settings file the user can actually find, next to the executable.
const envOut = path.join(DIST, 'gestureos.env');
if (!fs.existsSync(envOut) && fs.existsSync(path.join(ROOT, '.env.example'))) {
  fs.copyFileSync(path.join(ROOT, '.env.example'), envOut);
}

const mb = (fs.statSync(OUT).size / 1048576).toFixed(0);
console.log(`\n  Done.  ${OUT}  (${mb} MB)\n`);
console.log('  Copy that one file anywhere and double-click it. Nothing to install.');
console.log('  Optional: keep gestureos.env beside it to change the port or turn on HTTPS.\n');
