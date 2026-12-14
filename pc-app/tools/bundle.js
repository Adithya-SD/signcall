/**
 * Builds public/vendor/net.js — the browser's networking bundle.
 *
 *   npm run bundle
 *
 * noble's AES-GCM and PBKDF2 have to reach the browser as one ES module.
 * They are bundled rather than imported because
 * `crypto.subtle` does not exist on an `http://<lan-ip>` origin, which is
 * exactly how a ward server is reached, so the ciphers have to be pure
 * JavaScript that ships with the page.
 *
 * Before this script the bundle was built by hand and committed, which meant
 * nobody could reproduce it or tell which versions were inside it.
 */

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'vendor', 'net.js');

const result = await build({
  entryPoints: [path.join(ROOT, 'tools', 'bundle', 'net-entry.js')],
  outfile: OUT,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome91', 'safari16', 'firefox90'],
  minify: true,
  // Kept, not stripped: these are MIT-licensed libraries and the licence asks
  // for the notice to travel with the code. It costs about a kilobyte.
  legalComments: 'eof',
  logLevel: 'warning',
});

if (result.errors.length) process.exit(1);
const size = fs.statSync(OUT).size;
process.stdout.write(`  public/vendor/net.js  ${(size / 1024).toFixed(0)} KB\n`);
