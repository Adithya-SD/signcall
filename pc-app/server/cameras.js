import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG_DIR, readJson, writeJson } from './config.js';
import { logger, redact } from './log.js';

const log = logger('cameras');
const FILE = path.join(CONFIG_DIR, 'cameras.json');

const ALLOWED_SCHEMES = new Set(['rtsp:', 'rtsps:', 'http:', 'https:']);

let cameras = normalizeAll(readJson(FILE, []));

function normalizeAll(list) {
  return Array.isArray(list) ? list.filter((c) => c && c.id && c.url) : [];
}

function persist() {
  try {
    writeJson(FILE, cameras);
  } catch (err) {
    log.error('could not save cameras.json', { error: err.message });
  }
}

export function listCameras() {
  return cameras.map(publicView);
}

/** Never hand the credentialed URL back to a browser. */
export function publicView(camera) {
  return {
    id: camera.id,
    name: camera.name,
    kind: camera.kind,
    transport: camera.transport,
    mirror: !!camera.mirror,
    rotate: camera.rotate || 0,
    url: redact(camera.url),
    addedAt: camera.addedAt,
  };
}

export function getCamera(id) {
  return cameras.find((c) => c.id === id) || null;
}

export function validateUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) throw new Error('A camera address is required.');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('That does not look like a camera address. It should start with rtsp:// or http://');
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new Error(`Unsupported address type "${parsed.protocol}". Use rtsp://, rtsps://, http:// or https://`);
  }
  if (!parsed.hostname) throw new Error('The camera address is missing a host name or IP.');
  return value;
}

export function addCamera(input) {
  const url = validateUrl(input.url);
  const camera = {
    id: crypto.randomBytes(6).toString('hex'),
    name: String(input.name || '').trim().slice(0, 60) || `Camera ${cameras.length + 1}`,
    url,
    kind: /^rtsps?:/i.test(url) ? 'rtsp' : 'http',
    transport: input.transport === 'udp' ? 'udp' : 'tcp',
    mirror: !!input.mirror,
    rotate: [0, 90, 180, 270].includes(Number(input.rotate)) ? Number(input.rotate) : 0,
    addedAt: Date.now(),
  };
  cameras.push(camera);
  persist();
  log.info('camera added', { id: camera.id, name: camera.name, url: redact(url) });
  return publicView(camera);
}

export function updateCamera(id, patch) {
  const camera = getCamera(id);
  if (!camera) return null;
  if (patch.url !== undefined && !String(patch.url).includes('****')) {
    camera.url = validateUrl(patch.url);
    camera.kind = /^rtsps?:/i.test(camera.url) ? 'rtsp' : 'http';
  }
  if (patch.name !== undefined) camera.name = String(patch.name).trim().slice(0, 60) || camera.name;
  if (patch.transport !== undefined) camera.transport = patch.transport === 'udp' ? 'udp' : 'tcp';
  if (patch.mirror !== undefined) camera.mirror = !!patch.mirror;
  if (patch.rotate !== undefined && [0, 90, 180, 270].includes(Number(patch.rotate))) {
    camera.rotate = Number(patch.rotate);
  }
  persist();
  return publicView(camera);
}

export function removeCamera(id) {
  const before = cameras.length;
  cameras = cameras.filter((c) => c.id !== id);
  if (cameras.length === before) return false;
  persist();
  log.info('camera removed', { id });
  return true;
}

/** Builds a camera object for a URL that has not been saved, for test previews. */
export function ephemeralCamera(input) {
  return {
    id: 'preview',
    name: 'Preview',
    url: validateUrl(input.url),
    transport: input.transport === 'udp' ? 'udp' : 'tcp',
  };
}
