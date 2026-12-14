/**
 * A road that ends at a ward hub: the USB road and the Wi-Fi road.
 *
 * Given one or more addresses, it dials all of them at once and keeps the
 * first that gets through the door: connected *and* answered `welcome` with
 * the GestureOS protocol name. A socket to a stale address that now belongs to
 * another machine connects and then loses, instead of winning.
 *
 * Once up, it pings every PING_MS and treats SILENCE_MS without hearing
 * anything as dead. A phone that walks off the Wi-Fi does not get a close
 * event for tens of seconds; this notices in a few and redials.
 *
 * Down, it redials on a gentle backoff (1, 2, 4, 8 s, then every 8 s), and at
 * once when told the network changed.
 */
export const HUB_PROTOCOL = 'gestureos-link';
const DIAL_MS = 5000;
const PING_MS = 2500;
const SILENCE_MS = 7500;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 8000;

/** http://host:port (or a ws URL) → ws://host:port/link */
export function linkUrl(origin) {
  try {
    const u = new URL(origin);
    const scheme = u.protocol === 'https:' || u.protocol === 'wss:' ? 'wss' : 'ws';
    return `${scheme}://${u.host}/link`;
  } catch {
    return null;
  }
}

export class HubRoad {
  /**
   * @param {object} o
   * @param {'usb'|'wifi'} o.name
   * @param {string} o.room          32 hex, the hashed ward code
   * @param {string[]} [o.addresses] origins or ws URLs to try
   * @param {typeof WebSocket} [o.WebSocket]  injectable for tests
   */
  constructor({ name, room, addresses = [], WebSocket: WS = globalThis.WebSocket }) {
    this.name = name;
    this.room = room;
    this.WS = WS;
    this.urls = [];
    for (const a of addresses) this.add(a, { quiet: true });
    this.state = this.urls.length ? 'down' : 'off';
    this.detail = this.urls.length ? '' : 'no address';
    this.ws = null;
    this.where = null;
    this.ms = null;
    this.attempt = 0;
    this.running = false;
    this.dialing = [];
    this.onframe = () => {};
    this.onstate = () => {};
  }

  /** Another address to try (a discovery answer, a scanned QR). */
  add(address, { quiet = false } = {}) {
    const url = linkUrl(address);
    if (!url || this.urls.includes(url)) return false;
    this.urls.push(url);
    if (!quiet && this.running && this.state !== 'up') this.kick();
    return true;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.dial();
  }

  stop() {
    this.running = false;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    for (const s of this.dialing) try { s.close(); } catch { /* gone */ }
    this.dialing = [];
    try { this.ws?.close(); } catch { /* gone */ }
    this.ws = null;
    this.set(this.urls.length ? 'down' : 'off', 'stopped');
  }

  /** The network changed: whatever we have may be dead, try again now. */
  kick() {
    if (!this.running) return;
    this.attempt = 0;
    if (this.state === 'up') { this.ping(true); return; }
    clearTimeout(this.retryTimer);
    if (!this.dialing.length) this.dial();
  }

  send(bytes) {
    if (this.state !== 'up' || this.ws?.readyState !== 1) return false;
    try { this.ws.send(bytes); return true; } catch { return false; }
  }

  set(state, detail = '') {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.onstate(this);
  }

  dial() {
    if (!this.running || this.ws || this.dialing.length) return;
    if (!this.urls.length) { this.set('off', 'no address'); return; }
    this.set('trying', this.urls.length === 1 ? this.urls[0] : `${this.urls.length} addresses`);
    const started = performance.now();
    let pending = this.urls.length;
    let won = false;
    const lost = (why) => {
      if (won || --pending > 0) return;
      this.dialing = [];
      this.retry(why);
    };

    for (const url of this.urls) {
      let ws;
      try {
        ws = new this.WS(url);
      } catch (e) {
        // A page on https refusing ws:// throws here rather than failing later.
        lost(e?.message || 'refused');
        continue;
      }
      ws.binaryType = 'arraybuffer';
      this.dialing.push(ws);
      let welcomed = false;
      const timer = setTimeout(() => { if (!welcomed) { try { ws.close(); } catch { /* */ } } }, DIAL_MS);
      ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', app: HUB_PROTOCOL, v: 2, room: this.room }));
      ws.onmessage = (e) => {
        if (welcomed) return;
        let m = null;
        try { m = typeof e.data === 'string' ? JSON.parse(e.data) : null; } catch { /* not ours */ }
        if (m?.t !== 'welcome' || m.app !== HUB_PROTOCOL) { try { ws.close(); } catch { /* */ } return; }
        welcomed = true;
        clearTimeout(timer);
        if (won || !this.running) { try { ws.close(); } catch { /* */ } return; }
        won = true;
        for (const other of this.dialing) if (other !== ws) try { other.close(); } catch { /* */ }
        this.dialing = [];
        this.adopt(ws, url, Math.round(performance.now() - started));
      };
      ws.onerror = () => {};
      ws.onclose = () => { clearTimeout(timer); if (!welcomed) lost('no answer'); };
    }
  }

  adopt(ws, url, ms) {
    this.ws = ws;
    this.where = url;
    this.ms = ms;
    this.attempt = 0;
    this.heard = performance.now();
    // Most recently working address first, so the next dial tries it first.
    this.urls = [url, ...this.urls.filter((u) => u !== url)];
    ws.onmessage = (e) => {
      this.heard = performance.now();
      if (typeof e.data === 'string') { if (e.data === 'ping') ws.send('pong'); return; }
      this.onframe(new Uint8Array(e.data));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pingTimer);
      this.retry('connection lost');
    };
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.ping(), PING_MS);
    this.set('up', new URL(url).host);
  }

  ping(now = false) {
    const ws = this.ws;
    if (!ws) return;
    if (performance.now() - this.heard > (now ? PING_MS * 2 : SILENCE_MS)) {
      // Silence. Close it ourselves rather than wait for the OS to notice.
      try { ws.close(); } catch { /* */ }
      if (this.ws === ws) { this.ws = null; clearInterval(this.pingTimer); this.retry('went silent'); }
      return;
    }
    try { ws.send('ping'); } catch { /* close follows */ }
  }

  retry(why) {
    if (!this.running) return;
    const wait = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(this.attempt, 3));
    this.attempt += 1;
    this.set('down', why);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.dial(), wait);
  }
}
