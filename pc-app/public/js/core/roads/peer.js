/**
 * The internet road: WebRTC data channels, introduced by the PeerJS broker.
 *
 * The same road FreeWatch takes away from home. Both ends are behind NAT and
 * neither can accept a connection, but both can dial out: each registers with
 * the free public PeerJS broker, they swap a description of themselves, and a
 * data channel opens straight between them. The broker sees who is looking for
 * whom and nothing else; it is out of the path once the channel is open. The
 * PeerJS wire protocol is spoken directly (one WebSocket, a handful of JSON
 * messages) instead of loading the 90 KB library.
 *
 * A ward is many devices, not one PC, so they meet at a rendezvous id derived
 * from the room: `gestureos-<room>`. Whoever registers it first is the hub for
 * the internet road; everyone else is told the id is taken, registers under a
 * random id of their own and opens a channel to the hub. The hub passes every
 * frame to every other member. When the hub goes away its members race to
 * claim the id, the broker gives it to exactly one, and the rest join that
 * one. No election code: the broker's "id taken" is the election.
 *
 * Two fallbacks, because a strict NAT on mobile data defeats a direct path
 * more often than anyone would like:
 *   - PeerJS's TURN servers are offered as ICE candidates.
 *   - If the channel still will not open, frames ride the broker itself as
 *     relayed signalling messages. They are sealed, small and few.
 *
 * Frames on a link: [type] [payload]. FRAME carries a sealed envelope; the
 * rest keep the link honest.
 */
import { toBase64, fromBase64, randomId } from '../seal.js';

const BROKER = 'wss://0.peerjs.com/peerjs';
const CLIENT = 'key=peerjs&version=1.5.4';
const ICE = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
  { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
];
/** Marks a relayed frame among ordinary ICE candidates. */
const RELAY = 'gestureos-relay';

const FRAME = 1, PING = 2, PONG = 3, HELLO = 4, WELCOME = 5;

const REGISTER_MS = 8000;   // broker must answer OPEN or ID-TAKEN by then
const OPEN_MS = 12000;      // a data channel that has not opened by then will not
const RELAY_MS = 8000;      // a hub that does not answer a relayed hello is not there
const BEAT_MS = 15000;      // broker heartbeat; it drops a silent socket in ~a minute
const PING_MS = 4000;
const SILENCE_MS = 14000;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 8000;

const jitter = (lo, hi) => lo + Math.random() * (hi - lo);

export class PeerRoad {
  /**
   * @param {object} o
   * @param {string} o.room  32 hex, the hashed ward code
   */
  constructor({ room, WebSocket: WS = globalThis.WebSocket, RTCPeerConnection: PC = globalThis.RTCPeerConnection, broker = BROKER }) {
    this.name = 'internet';
    this.anchor = `gestureos-${room.slice(0, 24)}`;
    // Kept for the life of the page: the broker hands a dropped id back to the
    // same token, so a hub that blips keeps its id instead of losing it.
    this.anchorToken = randomId(6);
    this.WS = WS;
    this.PC = PC;
    this.brokerUrl = broker;
    this.state = PC ? 'down' : 'off';
    this.detail = PC ? '' : 'no WebRTC here';
    this.role = null;
    this.links = new Map();
    this.gen = 0;
    this.attempt = 0;
    this.running = false;
    this.onframe = () => {};
    this.onstate = () => {};
  }

  start() {
    if (this.running || !this.PC || !this.WS) return;
    this.running = true;
    this.claim();
  }

  stop() {
    this.running = false;
    this.cleanup();
    this.set(this.PC ? 'down' : 'off', 'stopped');
  }

  kick() {
    if (!this.running) return;
    this.attempt = 0;
    if (this.state === 'up' && this.role === 'hub') {
      // Its links mend themselves or drop; the registration may be a dead
      // socket from the old network, so make a fresh one.
      this.broker?.close();
      this.hubLostBroker();
      return;
    }
    // A member may be sitting on a link that died with the old network.
    // Starting again is cheap and is what a network change needs.
    this.cleanup();
    this.claim();
  }

  /** @returns {boolean} whether it went to at least one link */
  send(bytes) {
    if (this.state !== 'up') return false;
    const framed = new Uint8Array(bytes.length + 1);
    framed[0] = FRAME;
    framed.set(bytes, 1);
    let sent = false;
    for (const link of this.links.values()) sent = this.sendTo(link, framed) || sent;
    return sent;
  }

  /* ----------------------------- plumbing ----------------------------- */

  set(state, detail = '') {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.onstate(this);
  }

  paintUp() {
    if (this.role === 'hub') return this.set('up', `hub · ${this.links.size} linked`);
    const hub = this.links.get(this.anchor);
    if (hub) this.set('up', hub.channel?.readyState === 'open' ? 'linked · direct' : 'linked · via broker');
  }

  cleanup() {
    this.gen += 1;
    clearTimeout(this.retryTimer);
    clearInterval(this.sweepTimer);
    this.broker?.close();
    this.broker = null;
    for (const link of this.links.values()) this.closeLink(link);
    this.links.clear();
    this.role = null;
  }

  retry(why) {
    if (!this.running) return;
    this.cleanup();
    const wait = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(this.attempt, 3)) + jitter(0, 500);
    this.attempt += 1;
    this.set('down', why);
    this.retryTimer = setTimeout(() => this.claim(), wait);
  }

  /** The hub is gone: start over soon, but not all members at the same instant. */
  restart(why) {
    if (!this.running) return;
    this.cleanup();
    this.set('trying', why);
    this.retryTimer = setTimeout(() => this.claim(), jitter(150, 1200));
  }

  /** One registration with the broker. Resolves nothing; reports through `on`. */
  openBroker(id, token, on) {
    const ws = new this.WS(`${this.brokerUrl}?${CLIENT}&id=${encodeURIComponent(id)}&token=${token}`);
    let beat = 0;
    let closed = false;
    const handle = {
      id,
      send: (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); },
      close: () => { closed = true; clearInterval(beat); try { ws.close(); } catch { /* */ } },
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'OPEN') { clearInterval(beat); beat = setInterval(() => handle.send({ type: 'HEARTBEAT' }), BEAT_MS); }
      on.message(m);
    };
    ws.onerror = () => {};
    ws.onclose = () => { clearInterval(beat); if (!closed) on.close(); };
    return handle;
  }

  /* ------------------------------ joining ------------------------------ */

  /** Try to become the hub. "Taken" means there is one: join it. */
  claim() {
    if (!this.running) return;
    const gen = ++this.gen;
    this.set('trying', 'finding the ward');
    let settled = false;
    const broker = this.openBroker(this.anchor, this.anchorToken, {
      message: (m) => {
        if (gen !== this.gen) return;
        if (!settled && m.type === 'OPEN') { settled = true; clearTimeout(timer); this.becomeHub(broker); return; }
        if (!settled && m.type === 'ID-TAKEN') { settled = true; clearTimeout(timer); broker.close(); this.join(gen); return; }
        if (settled) this.hubSignal(m);
        else if (m.type === 'ERROR' || m.type === 'INVALID-KEY') { settled = true; this.retry(`broker: ${m.payload?.msg || m.type}`); }
      },
      close: () => { if (gen === this.gen && !settled) this.retry('broker unreachable'); else if (gen === this.gen && this.role === 'hub') this.hubLostBroker(); },
    });
    this.broker = broker;
    const timer = setTimeout(() => { if (gen === this.gen && !settled) { settled = true; this.retry('broker did not answer'); } }, REGISTER_MS);
  }

  becomeHub(broker) {
    this.role = 'hub';
    this.broker = broker;
    this.attempt = 0;
    this.startSweep();
    this.paintUp();
  }

  /** The hub's registration dropped. Its links still work; get the id back. */
  hubLostBroker() {
    const gen = this.gen;
    this.broker = null;
    setTimeout(() => {
      if (gen !== this.gen || !this.running) return;
      const broker = this.openBroker(this.anchor, this.anchorToken, {
        message: (m) => {
          if (gen !== this.gen) return;
          if (m.type === 'OPEN') { this.broker = broker; return; }
          // Someone else holds it now: two hubs would split the ward. Step down.
          if (m.type === 'ID-TAKEN') { broker.close(); this.restart('another device took over'); return; }
          this.hubSignal(m);
        },
        close: () => { if (gen === this.gen) this.hubLostBroker(); },
      });
    }, jitter(800, 2000));
  }

  /** As a member: register under our own id and open a channel to the hub. */
  join(gen) {
    const me = `${this.anchor}-${randomId(4)}`;
    const connectionId = `dc_${randomId(6)}`;
    const link = { id: this.anchor, pc: null, channel: null, relay: false, heard: performance.now(), connectionId, ice: [], remote: false };
    let opened = false;
    const broker = this.openBroker(me, randomId(6), {
      message: async (m) => {
        if (gen !== this.gen) return;
        const p = m.payload || {};
        if (m.type === 'OPEN') return this.offer(link, broker, gen);
        if (m.type === 'ANSWER' && p.connectionId === connectionId && link.pc) {
          await link.pc.setRemoteDescription(p.sdp).catch(() => {});
          link.remote = true;
          for (const c of link.ice.splice(0)) link.pc.addIceCandidate(c).catch(() => {});
          return;
        }
        if (m.type === 'CANDIDATE' && p.connectionId === RELAY && m.src === this.anchor) return this.relayIn(link, p.d);
        if (m.type === 'CANDIDATE' && p.connectionId === connectionId && p.candidate && link.pc) {
          if (link.remote) link.pc.addIceCandidate(p.candidate).catch(() => {}); else link.ice.push(p.candidate);
          return;
        }
        // The hub is not registered at all: claim the id ourselves, now.
        if (m.type === 'EXPIRE' && m.src === this.anchor) return this.restart('the ward hub left');
        if (m.type === 'ERROR' || m.type === 'ID-TAKEN' || m.type === 'INVALID-KEY') this.retry(`broker: ${p.msg || m.type}`);
      },
      close: () => {
        if (gen !== this.gen) return;
        if (!opened && !link.relay) this.retry('broker unreachable');
        else if (link.relay) this.restart('broker lost');
      },
    });
    this.broker = broker;
    this.links.set(this.anchor, link);
    this.role = 'member';

    link.onOpen = () => {
      opened = true;
      // The broker has done its job; the channel no longer needs it.
      if (!link.relay) { broker.close(); if (this.broker === broker) this.broker = null; }
      link.relay = false;
      this.attempt = 0;
      this.startSweep();
      this.paintUp();
    };

    setTimeout(() => {
      if (gen !== this.gen || opened) return;
      // No direct path. Ask the hub, through the broker, whether it is there.
      this.sendTo({ ...link, relay: true }, new Uint8Array([HELLO]));
      link.awaitingWelcome = setTimeout(() => {
        if (gen === this.gen && !link.relay && !opened) this.retry('no path to the ward hub');
      }, RELAY_MS);
    }, OPEN_MS);
  }

  async offer(link, broker, gen) {
    const pc = new this.PC({ iceServers: ICE });
    link.pc = pc;
    const channel = pc.createDataChannel(link.connectionId, { ordered: true });
    this.wireChannel(link, channel);
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      broker.send({ type: 'CANDIDATE', dst: this.anchor, payload: { candidate: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex }, type: 'data', connectionId: link.connectionId } });
    };
    this.watchPath(link, pc);
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (gen !== this.gen) return;
      broker.send({ type: 'OFFER', dst: this.anchor, payload: { sdp: { type: offer.type, sdp: offer.sdp }, type: 'data', connectionId: link.connectionId, label: link.connectionId, reliable: true, serialization: 'raw', browser: 'chrome' } });
    } catch (e) {
      this.retry(`could not make an offer (${e?.message || e})`);
    }
  }

  /* -------------------------------- hub -------------------------------- */

  hubSignal(m) {
    const p = m.payload || {};
    const src = m.src;
    if (!src) return;
    if (m.type === 'OFFER') return this.accept(src, p);
    if (m.type === 'CANDIDATE' && p.connectionId === RELAY) {
      let link = this.links.get(src);
      if (!link) { link = { id: src, pc: null, channel: null, relay: true, heard: performance.now() }; this.links.set(src, link); this.paintUp(); }
      link.relay = true;
      return this.relayIn(link, p.d);
    }
    if (m.type === 'CANDIDATE') {
      const link = this.links.get(src);
      if (!link?.pc || link.connectionId !== p.connectionId || !p.candidate) return;
      if (link.remote) link.pc.addIceCandidate(p.candidate).catch(() => {}); else link.ice.push(p.candidate);
      return;
    }
    if (m.type === 'LEAVE' || m.type === 'EXPIRE') this.dropLink(src);
  }

  async accept(src, p) {
    this.dropLink(src);
    const gen = this.gen;
    const pc = new this.PC({ iceServers: ICE });
    const link = { id: src, pc, channel: null, relay: false, heard: performance.now(), connectionId: p.connectionId, ice: [], remote: false };
    this.links.set(src, link);
    link.onOpen = () => this.paintUp();
    pc.ondatachannel = (e) => this.wireChannel(link, e.channel);
    pc.onicecandidate = (e) => {
      if (!e.candidate) return;
      this.broker?.send({ type: 'CANDIDATE', dst: src, payload: { candidate: { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex }, type: 'data', connectionId: p.connectionId } });
    };
    this.watchPath(link, pc);
    try {
      await pc.setRemoteDescription(p.sdp);
      link.remote = true;
      for (const c of link.ice.splice(0)) pc.addIceCandidate(c).catch(() => {});
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (gen !== this.gen) return;
      this.broker?.send({ type: 'ANSWER', dst: src, payload: { sdp: { type: answer.type, sdp: answer.sdp }, type: 'data', connectionId: p.connectionId, browser: 'chrome' } });
    } catch {
      this.dropLink(src);
    }
  }

  dropLink(id) {
    const link = this.links.get(id);
    if (!link) return;
    this.links.delete(id);
    this.closeLink(link);
    if (this.role === 'hub') this.paintUp();
  }

  /* ------------------------------- links ------------------------------- */

  wireChannel(link, channel) {
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => { link.channel = channel; link.heard = performance.now(); link.onOpen?.(); };
    channel.onmessage = (e) => this.frameIn(link, new Uint8Array(e.data));
    channel.onclose = () => this.linkLost(link);
  }

  /**
   * 'disconnected' is what a network switch looks like, and Chromium waits
   * ~30 s before calling it 'failed'. A path that has not come back in 8 s is
   * cut loose. (FreeWatch learned that 3 s kills links mobile radios recover.)
   */
  watchPath(link, pc) {
    let stale = 0;
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'failed') { if (link.channel) this.linkLost(link); }
      else if (s === 'disconnected') { clearTimeout(stale); stale = setTimeout(() => { if (pc.connectionState !== 'connected') this.linkLost(link); }, 8000); }
      else if (s === 'connected') clearTimeout(stale);
    };
  }

  linkLost(link) {
    if (this.links.get(link.id) !== link) return;
    if (this.role === 'hub') return this.dropLink(link.id);
    this.restart('lost the ward hub');
  }

  closeLink(link) {
    clearTimeout(link.awaitingWelcome);
    try { link.channel?.close(); } catch { /* */ }
    try { link.pc?.close(); } catch { /* */ }
  }

  sendTo(link, framed) {
    if (link.channel?.readyState === 'open') {
      try { link.channel.send(framed); return true; } catch { return false; }
    }
    if (link.relay && this.broker) {
      this.broker.send({ type: 'CANDIDATE', dst: link.id, payload: { type: 'data', connectionId: RELAY, d: toBase64(framed) } });
      return true;
    }
    return false;
  }

  relayIn(link, data) {
    let bytes;
    try { bytes = fromBase64(String(data || '')); } catch { return; }
    if (bytes[0] === WELCOME && this.role === 'member' && !link.channel) {
      clearTimeout(link.awaitingWelcome);
      link.relay = true;
      this.attempt = 0;
      this.startSweep();
      this.paintUp();
    }
    this.frameIn(link, bytes);
  }

  frameIn(link, bytes) {
    link.heard = performance.now();
    switch (bytes[0]) {
      case FRAME: {
        this.onframe(bytes.subarray(1));
        if (this.role === 'hub') for (const other of this.links.values()) if (other !== link) this.sendTo(other, bytes);
        break;
      }
      case PING: this.sendTo(link, new Uint8Array([PONG])); break;
      case HELLO: if (this.role === 'hub') { link.relay = !link.channel; this.sendTo(link, new Uint8Array([WELCOME])); this.paintUp(); } break;
      default: break;
    }
  }

  /** Ping every link; drop the silent ones. */
  startSweep() {
    clearInterval(this.sweepTimer);
    this.sweepTimer = setInterval(() => {
      const now = performance.now();
      for (const link of [...this.links.values()]) {
        if (!link.channel && !link.relay) {
          // Still negotiating. One that never finishes must not linger.
          if (this.role === 'hub' && now - link.heard > OPEN_MS + RELAY_MS + 5000) this.dropLink(link.id);
          continue;
        }
        if (now - link.heard > SILENCE_MS) { this.linkLost(link); continue; }
        this.sendTo(link, new Uint8Array([PING]));
      }
    }, PING_MS);
  }
}
