import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CONFIG_DIR } from './config.js';
import { logger } from './log.js';

const log = logger('tls');
const TLS_DIR = path.join(CONFIG_DIR, 'tls');
const CERT_FILE = path.join(TLS_DIR, 'cert.pem');
const KEY_FILE = path.join(TLS_DIR, 'key.pem');
const META_FILE = path.join(TLS_DIR, 'hosts.json');

/**
 * HTTPS, because the mobile app needs it.
 *
 * Browsers only allow service workers, push notifications and camera access
 * on a secure origin. localhost counts as secure; http://192.168.1.20 does
 * not. So a phone opening the receiver over the ward's wifi would get no
 * notifications at all — which is the whole point of the app — unless the
 * server speaks HTTPS.
 *
 * A self-signed certificate is generated on first run covering localhost and
 * every local address this machine has. Phones show a warning the first time
 * and remember the exception afterwards. For a deployment where that warning
 * is unacceptable, point SSL_CERT and SSL_KEY at a real certificate, or put
 * the server behind a tunnel that terminates TLS for you.
 */

function localHosts() {
  // IPv4 and names only: an IPv6 literal has to be encoded as an IP entry
  // rather than a DNS one, and putting "::1" in as a hostname produces a
  // certificate that quietly does not cover it.
  const hosts = new Set(['localhost', '127.0.0.1']);
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4') hosts.add(entry.address);
    }
  }
  hosts.add(os.hostname());
  hosts.add(`${os.hostname()}.local`);
  return [...hosts];
}

const isIPv4 = (value) => /^\d{1,3}(\.\d{1,3}){3}$/.test(value);

function cached(hosts) {
  if (!fs.existsSync(CERT_FILE) || !fs.existsSync(KEY_FILE)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
    // Regenerate when the machine's addresses change, or the certificate is
    // close to expiring — a laptop that moved between networks would
    // otherwise present a certificate that no longer names its own address.
    const sameHosts = JSON.stringify(meta.hosts) === JSON.stringify(hosts);
    const fresh = Date.now() < meta.expiresAt - 7 * 24 * 3600 * 1000;
    if (!sameHosts || !fresh) return null;
    return {
      cert: fs.readFileSync(CERT_FILE, 'utf8'),
      key: fs.readFileSync(KEY_FILE, 'utf8'),
      generated: false,
      fingerprint: meta.fingerprint,
    };
  } catch {
    return null;
  }
}

async function generate(hosts) {
  let selfsigned;
  try {
    selfsigned = (await import('selfsigned')).default;
  } catch {
    throw new Error(
      'HTTPS was requested but the "selfsigned" package is not installed. ' +
      'Run "npm install", or supply SSL_CERT and SSL_KEY in your .env file.',
    );
  }

  const days = 825; // the longest span browsers still accept
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'GestureOS' }],
    {
      days,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        { name: 'basicConstraints', cA: true },
        {
          name: 'keyUsage',
          keyCertSign: true,
          digitalSignature: true,
          keyEncipherment: true,
        },
        { name: 'extKeyUsage', serverAuth: true },
        {
          name: 'subjectAltName',
          altNames: hosts.map((host) => (
            isIPv4(host) ? { type: 7, ip: host } : { type: 2, value: host }
          )),
        },
      ],
    },
  );

  fs.mkdirSync(TLS_DIR, { recursive: true });
  fs.writeFileSync(CERT_FILE, pems.cert, 'utf8');
  fs.writeFileSync(KEY_FILE, pems.private, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(META_FILE, JSON.stringify({
    hosts,
    fingerprint: pems.fingerprint,
    createdAt: Date.now(),
    expiresAt: Date.now() + days * 24 * 3600 * 1000,
  }, null, 2), 'utf8');

  log.info('generated a self-signed certificate', { hosts: hosts.length });
  return { cert: pems.cert, key: pems.private, generated: true, fingerprint: pems.fingerprint };
}

/**
 * @returns {Promise<{cert:string,key:string,generated:boolean,supplied?:boolean}|null>}
 *          null when HTTPS is not wanted.
 */
export async function resolveTls() {
  const wanted = /^(1|true|yes|on)$/i.test(process.env.HTTPS || '');
  const certPath = process.env.SSL_CERT;
  const keyPath = process.env.SSL_KEY;

  if (certPath && keyPath) {
    try {
      return {
        cert: fs.readFileSync(certPath, 'utf8'),
        key: fs.readFileSync(keyPath, 'utf8'),
        generated: false,
        supplied: true,
      };
    } catch (err) {
      throw new Error(`Could not read the certificate files: ${err.message}`);
    }
  }

  if (!wanted) return null;

  const hosts = localHosts();
  return cached(hosts) || generate(hosts);
}

export { localHosts };
