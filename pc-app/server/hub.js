/**
 * The ward hub. The Wi-Fi road and the USB road both end here.
 *
 * Every device on a ward opens one WebSocket to /link and names its room: a
 * hash of the ward code, never the code itself. The hub passes each binary
 * frame to every other socket in the same room and does nothing else. Frames
 * are AES-GCM sealed by the pages with a key this process never has, so the
 * hub can carry an alert but cannot read or forge one.
 *
 * The first frame either way is a handshake, because a socket that connects
 * is not proof of anything: last week's address can belong to a different
 * machine today. A client counts the road as open only once the hub has
 * answered `welcome` with the right protocol name.
 *
 * Wire, deliberately small:
 *   client → hub  text   {"t":"hello","app":"gestureos-link","v":2,"room":"<32 hex>"}
 *   hub → client  text   {"t":"welcome","app":"gestureos-link","v":2,"hub":"<id>","peers":N}
 *   either way    text   "ping" / "pong"     liveness, answered at once
 *   either way    binary sealed envelope      relayed to the rest of the room
 */
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';

export const PROTOCOL = 'gestureos-link';
export const VERSION = 2;

/** An alert is a few hundred bytes sealed. Anything near this is not one. */
const MAX_FRAME = 16 * 1024;
/** How long a new socket has to say hello before it is dropped. */
const HELLO_MS = 5000;
/** Transport-level ping, for sockets that went away without closing. */
const SWEEP_MS = 10_000;
/** Per socket: this many frames per window, the rest are dropped, not relayed. */
const RATE_FRAMES = 120;
const RATE_WINDOW_MS = 10_000;
const ROOM = /^[0-9a-f]{32}$/;

export function createHub({ log } = {}) {
  const id = crypto.randomBytes(6).toString('hex');
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME });
  /** room -> Set<WebSocket> */
  const rooms = new Map();

  function leave(ws) {
    const set = ws.room && rooms.get(ws.room);
    if (!set) return;
    set.delete(ws);
    if (!set.size) rooms.delete(ws.room);
  }

  function admit(ws, raw) {
    let hello;
    try { hello = JSON.parse(raw.toString()); } catch { hello = null; }
    if (!hello || hello.t !== 'hello' || hello.app !== PROTOCOL || !ROOM.test(String(hello.room))) {
      ws.close(4000, 'not a GestureOS client');
      return;
    }
    ws.room = hello.room;
    if (!rooms.has(ws.room)) rooms.set(ws.room, new Set());
    const set = rooms.get(ws.room);
    set.add(ws);
    ws.send(JSON.stringify({ t: 'welcome', app: PROTOCOL, v: VERSION, hub: id, peers: set.size - 1 }));
    log?.info(`${ws.road} device joined room ${ws.room.slice(0, 6)}… (${set.size} here)`);
  }

  function relay(ws, data) {
    const now = Date.now();
    if (now - ws.windowAt > RATE_WINDOW_MS) { ws.windowAt = now; ws.frames = 0; }
    if (++ws.frames > RATE_FRAMES) return;
    for (const other of rooms.get(ws.room) || []) {
      if (other !== ws && other.readyState === other.OPEN) other.send(data, { binary: true });
    }
  }

  wss.on('connection', (ws, req) => {
    // The USB road arrives through adb's reverse tunnel, so it is the only
    // traffic that comes from this machine's own loopback.
    const from = req.socket.remoteAddress || '';
    ws.road = /^(::ffff:)?127\.|^::1$/.test(from) ? 'USB/local' : 'Wi-Fi';
    ws.room = null;
    ws.alive = true;
    ws.frames = 0;
    ws.windowAt = Date.now();
    const hello = setTimeout(() => { if (!ws.room) ws.terminate(); }, HELLO_MS);

    ws.on('pong', () => { ws.alive = true; });
    ws.on('message', (data, isBinary) => {
      ws.alive = true;
      if (!ws.room) { clearTimeout(hello); if (!isBinary) admit(ws, data); else ws.close(4000, 'hello first'); return; }
      if (isBinary) return relay(ws, data);
      if (data.toString() === 'ping') ws.send('pong');
    });
    ws.on('close', () => { clearTimeout(hello); leave(ws); });
    ws.on('error', () => { /* close follows */ });
  });

  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      try { ws.ping(); } catch { /* closing */ }
    }
  }, SWEEP_MS);
  sweep.unref();

  return {
    id,
    handleUpgrade(req, socket, head) {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    },
    stats() {
      let devices = 0;
      for (const set of rooms.values()) devices += set.size;
      return { rooms: rooms.size, devices };
    },
    close() {
      clearInterval(sweep);
      for (const ws of wss.clients) { try { ws.close(1001, 'hub stopping'); } catch { /* gone */ } }
      wss.close();
    },
  };
}
