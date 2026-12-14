/**
 * How an alert travels from a bed to a nurse.
 *
 * Three roads, the same three FreeWatch uses:
 *
 *   usb       ws://127.0.0.1:41235/link  Android app only. The ward computer
 *                                        opens it with adb reverse when the
 *                                        phone is plugged in. No Wi-Fi needed.
 *   wifi      ws://<ward computer>/link   the page's own origin, an address
 *                                        found by discovery or carried in a QR.
 *   internet  WebRTC through the PeerJS   anywhere, no ward computer needed.
 *             broker (roads/peer.js)
 *
 * Every road is dialled at once and you never pick one. The internet is given
 * a head start to lose: it is dialled HEAD_START_MS after the direct roads, or
 * as soon as they have all failed. Unlike FreeWatch it then stays up, because
 * a ward is not one PC: the nurse at home is only on the internet, and the bed
 * cannot know they are there unless it is too.
 *
 * Every message goes down every road that is up, sealed with the ward key.
 * Receivers keep the first copy and drop the rest by id, so the fastest road
 * wins each message and a dead road costs nothing. Alerts are confirmed by a
 * receipt and re-sent until one comes back.
 *
 * Bridging: a device that hears someone on only one road passes new messages
 * from its other roads onto that one. A bed on a hospital LAN with no internet
 * and a nurse on mobile data then still reach each other through any device
 * that has both, and dedup stops a message going round twice.
 */
import { HubRoad } from './roads/hub.js';
import { PeerRoad } from './roads/peer.js';
import { deriveKeys, seal, open, randomId } from './seal.js';

/** The port the app dials on its own phone. Must match server/usb.js. */
export const USB_PORT = 41235;
export const ROAD_NAMES = { usb: 'USB', wifi: 'Wi-Fi', internet: 'Internet' };

const HEAD_START_MS = 1500;
const HEARTBEAT_MS = 4000;
/** A peer not heard on a road for this long is no longer on it. */
const PRESENCE_MS = HEARTBEAT_MS * 3;
const RETRY_MS = 1500;
/** After this long without a receipt the sender is told, and it keeps trying. */
const LATE_MS = 15_000;
/** And gives up only after this long. */
const GIVE_UP_MS = 10 * 60_000;
const SEEN_LIMIT = 1000;

export const uid = () => randomId(12);

/** Which roads a network setting allows. 'lan' is the old name for 'ward'. */
export function roadsFor(network) {
  if (network === 'internet') return ['internet'];
  if (network === 'ward' || network === 'lan') return ['usb', 'wifi'];
  return ['usb', 'wifi', 'internet'];
}

/**
 * Where a ward computer might be, best first. The page's own origin when a
 * ward computer served it; otherwise whatever was found or scanned.
 */
export function wardAddresses({ origin, extra = [] }) {
  const out = [];
  const add = (a) => { if (a && /^(https?|wss?):\/\//.test(a) && !out.includes(a)) out.push(a.replace(/\/+$/, '')); };
  if (origin && /^https?:/.test(origin) && !/androidplatform\.net/.test(origin)) add(origin);
  for (const a of extra) add(a);
  return out;
}

export class Link extends EventTarget {
  /**
   * @param {object} o
   * @param {'patient'|'nurse'} o.role
   * @param {string} o.ward                    ward code, the shared secret
   * @param {'auto'|'ward'|'internet'} [o.network]
   * @param {string[]} [o.servers]             ward computer addresses
   * @param {boolean} [o.usb]                  dial the USB road (the app does)
   * @param {string} [o.bed]
   * @param {string} [o.name]
   * @param {object} [o.roads]                 injected roads, for tests
   */
  constructor(o) {
    super();
    this.role = o.role;
    this.ward = String(o.ward || '').trim().toUpperCase();
    this.network = ['auto', 'ward', 'lan', 'internet'].includes(o.network) ? (o.network === 'lan' ? 'ward' : o.network) : 'auto';
    this.bed = o.bed || '';
    this.name = o.name || '';
    this.id = uid();
    this.options = o;
    this.peers = new Map();       // id -> { role, bed, name, camera, seen: { road: t } }
    this.seen = new Set();
    this.seenOrder = [];
    this.receipted = new Map();
    this.outbox = new Map();      // id -> { msg, bytes, firstAt, sentAt, tries, late }
    this.stats = { sent: 0, received: 0, by: { usb: 0, wifi: 0, internet: 0 }, lastRtt: null, lastRoad: null };
    this.closed = false;
  }

  start() {
    const { key, room } = deriveKeys(this.ward);
    this.key = key;
    this.room = room;
    const allowed = roadsFor(this.network);
    const o = this.options;
    const made = o.roads || {
      usb: new HubRoad({ name: 'usb', room, addresses: o.usb ? [`ws://127.0.0.1:${USB_PORT}`] : [] }),
      wifi: new HubRoad({ name: 'wifi', room, addresses: o.servers || [] }),
      internet: new PeerRoad({ room }),
    };
    this.roads = {};
    for (const name of ['usb', 'wifi', 'internet']) {
      const road = made[name];
      if (!road) continue;
      this.roads[name] = road;
      road.onframe = (bytes) => this.receive(bytes, name);
      road.onstate = () => this.roadChanged(name);
      if (!allowed.includes(name)) { road.state = 'off'; road.detail = 'turned off'; }
    }

    const direct = ['usb', 'wifi'].filter((n) => allowed.includes(n) && this.roads[n] && this.roads[n].state !== 'off');
    for (const n of direct) this.roads[n].start();
    if (allowed.includes('internet') && this.roads.internet) {
      // The head start: at the ward, the cable or the Wi-Fi is up before the
      // internet has spent anything, and it is what the header shows first.
      if (!direct.length) this.roads.internet.start();
      else this.headStart = setTimeout(() => this.roads.internet.start(), HEAD_START_MS);
    }

    this.timer = setInterval(() => { this.heartbeat(); this.flush(); this.reap(); }, HEARTBEAT_MS);
    this.heartbeat();
    this.emitRoads();
    return this;
  }

  /** A ward computer address learned after start (discovery, a QR). */
  addServer(address) {
    if (!address || !this.roads?.wifi) return;
    if (this.roads.wifi.state === 'off' && !roadsFor(this.network).includes('wifi')) return;
    const added = this.roads.wifi.add(address);
    if (added && !this.roads.wifi.running && !this.closed) this.roads.wifi.start();
  }

  /** The network changed under us: redial everything now, don't wait for timeouts. */
  kick() {
    if (this.closed) return;
    for (const road of Object.values(this.roads || {})) road.kick?.();
  }

  roadChanged(name) {
    const road = this.roads[name];
    if (road.state === 'up') {
      // A road just opened: tell it who we are and send anything waiting.
      this.heartbeat();
      for (const entry of this.outbox.values()) entry.sentAt = 0;
      this.flush();
    }
    // Every direct road has failed: no point making the internet wait.
    if (this.headStart && ['usb', 'wifi'].every((n) => !this.roads[n] || ['off', 'down'].includes(this.roads[n].state))) {
      clearTimeout(this.headStart);
      this.headStart = null;
      this.roads.internet?.start();
    }
    this.emitRoads();
  }

  /* ----------------------------- sending ----------------------------- */

  publish(msg, { reliable = false } = {}) {
    const full = { id: msg.id || uid(), from: this.id, role: this.role, bed: this.bed, name: this.name, ts: Date.now(), ...msg };
    if (reliable) full.reliable = true;
    const bytes = seal(this.key, full);
    if (reliable) this.outbox.set(full.id, { msg: full, bytes, firstAt: Date.now(), sentAt: performance.now(), tries: 0, late: false });
    this.transmit(bytes);
    this.markSeen(full.id);
    this.stats.sent += 1;
    return full;
  }

  /** @returns {string[]} the roads it went out on */
  transmit(bytes, except = null) {
    const used = [];
    for (const [name, road] of Object.entries(this.roads)) {
      if (name !== except && road.state === 'up' && road.send(bytes)) used.push(name);
    }
    return used;
  }

  flush() {
    const now = performance.now();
    for (const [id, entry] of this.outbox) {
      const age = Date.now() - entry.firstAt;
      if (!entry.late && age > LATE_MS) { entry.late = true; this.emit('undelivered', { ...entry.msg, giveUp: false }); }
      if (age > GIVE_UP_MS) { this.outbox.delete(id); this.emit('undelivered', { ...entry.msg, giveUp: true }); continue; }
      if (now - entry.sentAt < RETRY_MS * Math.min(entry.tries + 1, 6)) continue;
      entry.sentAt = now;
      if (this.transmit(entry.bytes).length) entry.tries += 1;
    }
  }

  heartbeat() {
    if (!this.key || this.closed) return;
    this.publish({ type: 'presence', camera: this.cameraOk ?? null });
  }

  /* ---------------------------- receiving ---------------------------- */

  markSeen(id) {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > SEEN_LIMIT) this.seen.delete(this.seenOrder.shift());
    return true;
  }

  receive(bytes, road) {
    let msg;
    try { msg = open(this.key, bytes); } catch { return; }     // another ward, or noise
    if (!msg || typeof msg.id !== 'string' || msg.from === this.id) return;

    // Who is reachable on which road is recorded for every copy, including
    // the duplicates dropped below: that is what bridging decides on.
    const now = Date.now();
    let peer = this.peers.get(msg.from);
    if (!peer && msg.type === 'presence') {
      peer = { id: msg.from, seen: {} };
      this.peers.set(msg.from, peer);
    }
    if (peer) {
      peer.seen[road] = now;
      const changed = peer.role === undefined || (msg.type === 'presence' && (peer.camera !== msg.camera || peer.bed !== msg.bed || peer.name !== msg.name));
      Object.assign(peer, { role: msg.role, bed: msg.bed, name: msg.name, lastSeen: now });
      if (msg.type === 'presence') peer.camera = msg.camera;
      if (changed) this.emit('peer', this.describe(peer));
    }

    if (!this.markSeen(msg.id)) {
      // A re-sent alert means our receipt was lost: answer again, at most
      // once a second however many roads the copies came down.
      if (msg.reliable && now - (this.receipted.get(msg.id) || 0) > 1000) this.receipt(msg.id);
      return;
    }
    this.bridge(bytes, road);
    if (msg.type === 'presence') return;

    this.stats.received += 1;
    this.stats.by[road] = (this.stats.by[road] || 0) + 1;

    if (msg.type === 'receipt') {
      const entry = this.outbox.get(msg.of);
      if (entry) {
        this.outbox.delete(msg.of);
        const rtt = Date.now() - entry.firstAt;
        this.stats.lastRtt = rtt;
        this.stats.lastRoad = road;
        this.emit('delivered', { id: msg.of, rtt, road, by: msg.name || '', tries: entry.tries });
      }
      return;
    }
    if (msg.reliable) this.receipt(msg.id);
    this.emit('message', { msg, road, hop: now - msg.ts });
  }

  receipt(of) {
    this.receipted.set(of, Date.now());
    if (this.receipted.size > SEEN_LIMIT) this.receipted.delete(this.receipted.keys().next().value);
    this.publish({ type: 'receipt', of });
  }

  /** Pass a new message on to roads where someone can be heard only there. */
  bridge(bytes, from) {
    const now = Date.now();
    for (const [name, road] of Object.entries(this.roads)) {
      if (name === from || road.state !== 'up') continue;
      const onlyThere = [...this.peers.values()].some((p) => now - (p.seen[name] || 0) < PRESENCE_MS && !(now - (p.seen[from] || 0) < PRESENCE_MS));
      if (onlyThere) road.send(bytes);
    }
  }

  reap() {
    const now = Date.now();
    for (const [id, p] of this.peers) {
      if (now - p.lastSeen > PRESENCE_MS) { this.peers.delete(id); this.emit('peer', { ...this.describe(p), gone: true }); }
    }
    this.emitRoads();
  }

  /** A peer as the screens want it: which roads it is on right now. */
  describe(p) {
    const now = Date.now();
    const roads = Object.keys(p.seen).filter((r) => now - p.seen[r] < PRESENCE_MS);
    return { id: p.id, role: p.role, bed: p.bed, name: p.name, camera: p.camera, roads };
  }

  /* -------------------------------- api -------------------------------- */

  list(role) { return [...this.peers.values()].filter((p) => !role || p.role === role).map((p) => this.describe(p)); }

  /** The road states, best first, plus which one carries traffic now. */
  roadStates() {
    const out = {};
    for (const [name, r] of Object.entries(this.roads || {})) out[name] = { state: r.state, detail: r.detail || '' };
    const best = ['usb', 'wifi', 'internet'].find((n) => out[n]?.state === 'up') || null;
    return { roads: out, best, network: this.network };
  }

  alert(binding, gesture) {
    return this.publish({ type: 'alert', gesture, action: binding.action, level: binding.level, title: binding.title, detail: binding.detail, icon: binding.icon }, { reliable: true });
  }
  retract(id) { return this.publish({ type: 'retract', of: id }, { reliable: true }); }
  acknowledge(id) { return this.publish({ type: 'ack', of: id }, { reliable: true }); }
  test() { return this.publish({ type: 'alert', test: true, action: 'test', level: 'routine', title: 'Test alert', detail: 'Sent from the nurse station', icon: '🧪' }, { reliable: true }); }
  setCamera(ok) { if (this.cameraOk !== ok) { this.cameraOk = ok; this.heartbeat(); } }
  setBed(bed) { this.bed = bed; this.heartbeat(); }
  setName(name) { this.name = name; this.heartbeat(); }

  emitRoads() { this.emit('roads', this.roadStates()); }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, fn) { this.addEventListener(type, (e) => fn(e.detail)); return this; }

  stop() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.headStart);
    for (const road of Object.values(this.roads || {})) road.stop();
  }
}

/**
 * Wire a Link to its surroundings: the Android shell's discovery and network
 * callbacks, and the browser's online / visibility events. Kept out of the
 * class so tests can run the class bare.
 */
export function attachEnvironment(link) {
  const kick = () => link.kick();
  addEventListener('online', kick);
  navigator.connection?.addEventListener?.('change', kick);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) kick(); });
  // Called by the Android app (NurseActivity / Station.kt).
  window.gestureos = Object.assign(window.gestureos || {}, {
    serverFound: (origin) => { try { localStorage.setItem('gestureos:server', origin); } catch { /* */ } link.addServer(origin); },
    networkChanged: kick,
  });
}
