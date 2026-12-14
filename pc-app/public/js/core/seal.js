/**
 * Sealing: what makes it safe to send an alert down roads we do not own.
 *
 * The ward code is the only secret. From it come an AES-256-GCM key (PBKDF2,
 * 60 000 rounds) and a room name (a separate, cheaper derivation), so the code
 * itself never appears on any wire, and the hub or the broker can carry an
 * alert but cannot read it, change it or make one up.
 *
 * Pure JavaScript (noble) rather than WebCrypto: crypto.subtle exists only on
 * https and localhost, and a ward computer is reached at http://10.x.x.x.
 */
import { gcm, pbkdf2, sha256 } from '../../vendor/net.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const randomId = (bytes = 12) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

/** @returns {{ key: Uint8Array, room: string }} room is 32 hex characters. */
export function deriveKeys(ward) {
  const secret = enc.encode(`gestureos:${String(ward).trim().toUpperCase()}`);
  const key = pbkdf2(sha256, secret, enc.encode('gestureos-ward-v1'), { c: 60000, dkLen: 32 });
  const room = hex(pbkdf2(sha256, secret, enc.encode('gestureos-topic-v1'), { c: 1000, dkLen: 16 }));
  return { key, room };
}

/** object → 12-byte nonce ‖ ciphertext+tag */
export function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = gcm(key, iv).encrypt(enc.encode(JSON.stringify(obj)));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

/** Throws on anything not sealed with this key. */
export function open(key, bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (buf.length < 29) throw new Error('too short');
  return JSON.parse(dec.decode(gcm(key, buf.subarray(0, 12)).decrypt(buf.subarray(12))));
}

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x2000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x2000));
  return btoa(s);
}

export function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
