/**
 * Builds the Android alert app and drops the APK somewhere obvious.
 *
 *   npm run apk
 *
 * Everything the Android build needs is checked first and reported in plain
 * language, because the alternative is a 300-line Gradle stack trace whose
 * actual message is "install Java".
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.join(ROOT, '..', 'phone-app');
const DIST = path.join(ROOT, '..', 'release');

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

function die(message, fix) {
  process.stderr.write(`\n  ${RED}${message}${RESET}\n`);
  if (fix) process.stderr.write(`\n  ${fix}\n`);
  process.stderr.write('\n');
  process.exit(1);
}

/* ------------------------------------------------------------------ *
 * What the build needs
 * ------------------------------------------------------------------ */

if (!fs.existsSync(ANDROID)) {
  die('The phone-app/ folder is missing.', 'It should sit next to pc-app/.');
}

// `java -version` prints to stderr, not stdout — reading only stdout gets an
// empty string from a perfectly good installation.
const java = spawnSync('java', ['-version'], { encoding: 'utf8', timeout: 15000 });
const javaVersion = java.error ? null : `${java.stderr || ''}${java.stdout || ''}`.trim() || null;
if (!javaVersion) {
  die(
    'Java is not installed, or not on the PATH.',
    'The Android build needs Java 17. Install Temurin 17 from https://adoptium.net\n' +
    '  and run this again.',
  );
}
const major = Number.parseInt((javaVersion.match(/version "(\d+)/) || [])[1] ?? '0', 10);
if (major && major < 17) {
  die(
    `Java ${major} is too old for this build.`,
    'Android Gradle Plugin 8.5 needs Java 17 or newer. Install Temurin 17 from https://adoptium.net',
  );
}

/** The SDK, in the order the Android tools themselves look for it. */
function findSdk() {
  const localProps = path.join(ANDROID, 'local.properties');
  if (fs.existsSync(localProps)) {
    const line = fs.readFileSync(localProps, 'utf8').split(/\r?\n/).find((l) => l.trim().startsWith('sdk.dir='));
    if (line) {
      const dir = line.slice(line.indexOf('=') + 1).trim().replace(/\\\\/g, '\\').replace(/\\:/g, ':');
      if (fs.existsSync(dir)) return { dir, from: 'phone-app/local.properties' };
    }
  }
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    if (process.env[key] && fs.existsSync(process.env[key])) return { dir: process.env[key], from: key };
  }
  const guesses = process.platform === 'win32'
    ? [path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk')]
    : process.platform === 'darwin'
      ? [path.join(os.homedir(), 'Library', 'Android', 'sdk')]
      : [path.join(os.homedir(), 'Android', 'Sdk')];
  for (const dir of guesses) if (fs.existsSync(dir)) return { dir, from: 'the usual location' };
  return null;
}

const sdk = findSdk();
if (!sdk) {
  die(
    'The Android SDK was not found.',
    'Install Android Studio (https://developer.android.com/studio), open it once so it\n' +
    '  downloads the SDK, then run this again. No project needs to be created.',
  );
}

// Write local.properties if it is missing or points somewhere that no longer
// exists, so a copy of this folder builds on a different machine.
const localProps = path.join(ANDROID, 'local.properties');
const escaped = sdk.dir.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
const wanted = `## Written by tools/apk.js. Points Gradle at the Android SDK on this machine.\nsdk.dir=${escaped}\n`;
if (!fs.existsSync(localProps) || !fs.readFileSync(localProps, 'utf8').includes(escaped)) {
  fs.writeFileSync(localProps, wanted, 'utf8');
}

const platforms = path.join(sdk.dir, 'platforms');
const hasPlatform = fs.existsSync(platforms) && fs.readdirSync(platforms).some((d) => /^android-(3[4-9]|[4-9]\d)$/.test(d));
if (!hasPlatform) {
  die(
    'The Android SDK is installed, but platform 34 is missing.',
    'Open Android Studio > Settings > Languages & Frameworks > Android SDK, tick\n' +
    '  "Android 14.0 (API 34)" and let it download. Then run this again.',
  );
}

/* ------------------------------------------------------------------ *
 * Build
 * ------------------------------------------------------------------ */

process.stdout.write(`\n  Building the GestureOS apps (Nurse and Bedside).\n`);
process.stdout.write(`  ${DIM}Java ${major || '?'} · SDK from ${sdk.from}${RESET}\n`);
process.stdout.write(`  ${DIM}The first build downloads a few hundred MB and takes a while.${RESET}\n\n`);

const release = !process.argv.includes('--debug');
const tasks = release
  ? ['testNurseReleaseUnitTest', 'assembleRelease']
  : ['testNurseDebugUnitTest', 'assembleDebug'];

const onWindows = process.platform === 'win32';
const wrapper = path.join(ANDROID, onWindows ? 'gradlew.bat' : 'gradlew');
const args = [...tasks, '--console=plain'];

// On Windows a .bat can only be run through the shell, and the shell re-splits
// on spaces — which breaks the moment the project sits in a folder named
// something like "hand gesture". So the whole command is assembled as one
// quoted string rather than handed over as an argument list; every part of it
// is a fixed literal from a few lines above.
const result = onWindows
  ? spawnSync(`"${wrapper}" ${args.join(' ')}`, {
    cwd: ANDROID,
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, ANDROID_HOME: sdk.dir, ANDROID_SDK_ROOT: sdk.dir },
  })
  : spawnSync(wrapper, args, {
    cwd: ANDROID,
    stdio: 'inherit',
    env: { ...process.env, ANDROID_HOME: sdk.dir, ANDROID_SDK_ROOT: sdk.dir },
  });

if (result.status !== 0) {
  die('The Android build failed. The Gradle output above says why.');
}

/* ------------------------------------------------------------------ *
 * Put it somewhere a person can find
 * ------------------------------------------------------------------ */

fs.mkdirSync(DIST, { recursive: true });
const kind = release ? 'release' : 'debug';
const made = [];
for (const flavour of ['nurse', 'bedside']) {
  const built = path.join(ANDROID, 'app', 'build', 'outputs', 'apk', flavour, kind, `app-${flavour}-${kind}.apk`);
  if (!fs.existsSync(built)) die('The build reported success but produced no APK.', `Expected it at ${built}`);
  const name = `GestureOS-${flavour === 'nurse' ? 'Nurse' : 'Bedside'}${release ? '' : '-debug'}.apk`;
  fs.copyFileSync(built, path.join(DIST, name));
  made.push(`${name}  (${(fs.statSync(path.join(DIST, name)).size / (1024 * 1024)).toFixed(1)} MB)`);
}
process.stdout.write([
  '',
  `  ${GREEN}Done.${RESET}`,
  ...made.map((m) => `    release/${m}`),
  '',
  '  Nurse: staff phones. Bedside: a phone propped at a bed (recognition works offline).',
  '  To install: plug the phone in and run  npm run apk:install  (add --bedside for the other),',
  '  or copy the file across and open it on the phone.',
  '', '',
].join('\n'));
