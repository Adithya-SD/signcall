import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { logger } from './log.js';

const log = logger('config');

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CONFIG_DIR = path.join(ROOT, 'config');
export const PUBLIC_DIR = path.join(ROOT, 'public');

/** Minimal .env reader so users do not need an extra dependency. */
function loadEnvFile() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile();

function int(name, fallback) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Find a usable ffmpeg. Order: explicit FFMPEG_PATH, then whatever is on
 * PATH, then the ffmpeg-static npm package. Returns null if none work,
 * which downgrades the app to "webcam only" rather than crashing.
 */
function resolveFfmpeg() {
  const candidates = [];
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  candidates.push('ffmpeg');
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 8000 });
      return bin;
    } catch { /* try the next candidate */ }
  }
  return null;
}

let ffmpegPath = resolveFfmpeg();
let ffmpegSource = ffmpegPath ? 'system' : 'missing';
let rtspTimeoutFlag = 'timeout';

/**
 * The RTSP socket timeout option was renamed: it is `-stimeout` up to ffmpeg
 * 4.x and `-timeout` from 5.x on, and passing the wrong one is fatal —
 * ffmpeg exits with "Unrecognized option" before it ever dials the camera.
 * Ask the binary which one it has rather than guessing.
 */
function probeRtspTimeoutFlag(bin) {
  try {
    const help = execFileSync(bin, ['-hide_banner', '-h', 'demuxer=rtsp'], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /^\s*-stimeout/m.test(help) ? 'stimeout' : 'timeout';
  } catch {
    return 'timeout';
  }
}
if (ffmpegPath) rtspTimeoutFlag = probeRtspTimeoutFlag(ffmpegPath);

/** ffmpeg-static is an optional dependency; import it only if we need it. */
export async function ensureFfmpeg() {
  if (ffmpegPath) return ffmpegPath;
  try {
    const mod = await import('ffmpeg-static');
    const bin = mod.default;
    if (bin && fs.existsSync(bin)) {
      execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 8000 });
      ffmpegPath = bin;
      ffmpegSource = 'bundled';
      rtspTimeoutFlag = probeRtspTimeoutFlag(bin);
      log.info('using bundled ffmpeg', { path: bin });
    }
  } catch {
    log.warn('no ffmpeg found - CCTV/IP camera bridging is disabled (webcams still work)');
  }
  return ffmpegPath;
}

export const config = {
  port: int('PORT', 8080),
  host: process.env.HOST || '0.0.0.0',
  token: process.env.GESTUREOS_TOKEN || '',
  bridge: {
    fps: Math.min(30, Math.max(1, int('BRIDGE_FPS', 12))),
    width: Math.min(1280, Math.max(160, int('BRIDGE_WIDTH', 640))),
    quality: Math.min(31, Math.max(2, int('BRIDGE_QUALITY', 7))),
    idleShutdownMs: int('BRIDGE_IDLE_MS', 10000),
  },
  get ffmpegPath() { return ffmpegPath; },
  get ffmpegSource() { return ffmpegSource; },
  get rtspTimeoutFlag() { return rtspTimeoutFlag; },
};

/** Constant-time-ish comparison so the token cannot be probed by timing. */
export function tokenOk(supplied) {
  if (!config.token) return true;
  const a = String(supplied ?? '');
  const b = config.token;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn(`could not read ${path.basename(file)}`, { error: err.message });
    return fallback;
  }
}

export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}
