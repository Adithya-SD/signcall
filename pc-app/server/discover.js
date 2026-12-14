/**
 * How a phone finds this computer without anyone typing an address.
 *
 * The nurse's app shouts one small UDP packet at the whole network and this
 * answers with the address it is reachable on. That is the entire protocol.
 *
 * Why not mDNS/Bonjour: it would mean a dependency, and on the campus networks
 * this has to survive, multicast is the first thing that gets filtered. A
 * plain broadcast on a fixed port is cruder, but it is twenty lines of the
 * standard library and it answers in a few milliseconds when it works at all.
 *
 * When it does not work — a network that blocks broadcast, or a phone on
 * mobile data — nothing here fails loudly. The phone simply hears nothing back
 * and takes the internet road instead, which needs no address.
 */
import dgram from 'node:dgram';
import os from 'node:os';
import { logger } from './log.js';

const log = logger('discover');

/** The port both sides agree on. Nothing else in the project uses it. */
export const DISCOVERY_PORT = 41234;

/** What a phone sends, and what it expects the first bytes of the reply to be. */
const PROBE = 'GESTUREOS?';
const REPLY = 'GESTUREOS!';

/**
 * Every IPv4 address this machine answers on, best first.
 *
 * A laptop on ward Wi-Fi usually has one. A laptop with a phone tethered, a
 * VM, or a VPN can have four, and the phone cannot tell which of them it can
 * reach — so the reply carries all of them and lets the phone try.
 */
function addresses() {
  const out = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}

/**
 * Start answering discovery probes.
 *
 * @param {object} o
 * @param {number} o.port    the port the web server is listening on
 * @param {string} o.scheme  'http' or 'https'
 * @returns {{ close: () => void }}
 */
export function startDiscovery({ port, scheme }) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  sock.on('message', (msg, from) => {
    if (!msg.toString('utf8').startsWith(PROBE)) return;
    const body = Buffer.from(
      REPLY + JSON.stringify({
        port,
        scheme,
        origins: addresses().map((ip) => `${scheme}://${ip}:${port}`),
      }),
      'utf8',
    );
    // Answer straight back to whoever asked rather than broadcasting the
    // reply: only the phone that shouted cares, and a ward may have several.
    sock.send(body, from.port, from.address, (err) => {
      if (err) log.warn(`could not answer ${from.address}: ${err.message}`);
    });
  });

  // A machine with the port already taken is not a reason to refuse to start —
  // it only means this one convenience is unavailable, and the phone has a
  // road that does not need it.
  sock.on('error', (err) => {
    log.warn(`discovery off (${err.code || err.message}); phones will need the QR or the internet road`);
    try { sock.close(); } catch { /* already gone */ }
  });

  sock.bind(DISCOVERY_PORT, () => {
    try { sock.setBroadcast(true); } catch { /* not fatal: we only ever reply unicast */ }
    log.info(`answering on udp/${DISCOVERY_PORT}`);
  });

  return { close: () => { try { sock.close(); } catch { /* already gone */ } } };
}
