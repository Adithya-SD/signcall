/**
 * The roads, tested the way they fail.
 *
 *   npm run test:link
 *
 * A real ward hub on a real port, real WebSockets, the real Link class. Only
 * the internet road is replaced by an in-memory bus, because WebRTC does not
 * exist in Node; its PeerJS half is exercised in a browser (see README).
 *
 * Most of what goes wrong with a link does not throw: an address that answers
 * but is the wrong machine, a hub that stops talking without closing, a road
 * that was down when the alert was sent, a receipt that got lost. Each of those
 * is a case below.
 */
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { createHub } from '../server/hub.js';
import { readyDevices } from '../server/usb.js';
import { Link, roadsFor, wardAddresses } from '../public/js/core/link.js';
import { HubRoad } from '../public/js/core/roads/hub.js';
import { deriveKeys, seal, open } from '../public/js/core/seal.js';

let failures = 0;
let passed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed += 1; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { failures += 1; console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? `  (${detail})` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(step); }
  return !!fn();
}

/** A ward hub on a free port, as the server runs it. */
async function startHub(port = 0) {
  const hub = createHub();
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => (req.url === '/link' ? hub.handleUpgrade(req, socket, head) : socket.destroy()));
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  const at = `http://127.0.0.1:${server.address().port}`;
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return {
    hub, at, port: server.address().port,
    async stop() { hub.close(); for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)); },
  };
}

/** The internet road's stand-in: every road on one bus hears every other. */
class Bus {
  constructor() { this.roads = new Set(); }
  road() {
    const bus = this;
    return {
      name: 'internet', state: 'down', detail: '', startedAt: null,
      onframe() {}, onstate() {},
      start() { this.startedAt = Date.now(); this.running = true; bus.roads.add(this); this.state = 'up'; this.onstate(this); },
      stop() { bus.roads.delete(this); this.state = 'down'; this.running = false; },
      kick() {},
      send(bytes) { for (const r of bus.roads) if (r !== this && r.state === 'up') setTimeout(() => r.onframe(new Uint8Array(bytes)), 1); return true; },
    };
  }
}
const off = () => ({ name: 'x', state: 'off', detail: '', onframe() {}, onstate() {}, start() {}, stop() {}, kick() {}, send() { return false; } });

function link(o) {
  const l = new Link(o);
  l.got = [];
  l.delivered = [];
  l.late = [];
  l.on('message', (m) => l.got.push(m));
  l.on('delivered', (d) => l.delivered.push(d));
  l.on('undelivered', (m) => l.late.push(m));
  return l.start();
}
const roads = (o) => ({
  usb: o.usb ?? off(),
  wifi: o.wifi ?? off(),
  internet: o.internet ?? off(),
});
const wifi = (room, addresses) => new HubRoad({ name: 'wifi', room, addresses });
const binding = { action: 'emergency', level: 'critical', title: 'EMERGENCY', detail: 'help', icon: '🚨' };

const ROOM = deriveKeys('WARD7').room;
const open_ = [];
const track = (...ls) => { open_.push(...ls); return ls; };

console.log('\n  Sealing');
{
  const a = deriveKeys('ward7');
  const b = deriveKeys('WARD7 ');
  check('the ward code is case- and space-insensitive', a.room === b.room);
  check('the room is 32 hex characters', /^[0-9a-f]{32}$/.test(a.room));
  const sealed = seal(a.key, { hello: 1 });
  check('a sealed message opens with the same ward', open(b.key, sealed).hello === 1);
  let refused = false;
  try { open(deriveKeys('WARD8').key, sealed); } catch { refused = true; }
  check('and not with another ward', refused);
  const tampered = sealed.slice(); tampered[20] ^= 1;
  refused = false;
  try { open(a.key, tampered); } catch { refused = true; }
  check('a changed byte is refused, not misread', refused);
}

console.log('\n  Settings');
check('auto uses every road', roadsFor('auto').join() === 'usb,wifi,internet');
check('ward keeps everything in the building', roadsFor('ward').join() === 'usb,wifi' && roadsFor('lan').join() === 'usb,wifi');
check('internet uses only the internet', roadsFor('internet').join() === 'internet');
check('the app\'s own origin is not mistaken for a ward computer',
  wardAddresses({ origin: 'https://appassets.androidplatform.net', extra: ['http://10.0.0.5:8080/'] }).join() === 'http://10.0.0.5:8080');
check('a page served by the ward computer tries it first',
  wardAddresses({ origin: 'http://192.168.1.9:8080', extra: ['http://10.0.0.5:8080'] })[0] === 'http://192.168.1.9:8080');
check('adb devices: only ready phones get a USB road',
  readyDevices('List of devices attached\nRZCW91\tdevice\nlocalhost:15555\toffline\nemulator-5554\tunauthorized\n\n').join() === 'RZCW91');

console.log('\n  The ward hub');
{
  const h = await startHub();
  const wsUrl = h.at.replace('http', 'ws') + '/link';
  const say = (frames) => new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    const got = [];
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => frames.forEach((f) => ws.send(f));
    ws.onmessage = (e) => got.push(e.data);
    ws.onclose = (e) => resolve({ got, code: e.code });
    setTimeout(() => { try { ws.close(); } catch { /* */ } }, 400);
  });
  const stranger = await say(['GET / HTTP/1.1']);
  check('something that is not GestureOS is turned away', stranger.code === 4000, `code ${stranger.code}`);
  const greeted = await say([JSON.stringify({ t: 'hello', app: 'gestureos-link', v: 2, room: ROOM })]);
  const welcome = JSON.parse(greeted.got[0] || '{}');
  check('a GestureOS client is welcomed by name', welcome.t === 'welcome' && welcome.app === 'gestureos-link');

  // Two rooms, three sockets: frames stay inside their room.
  const join = (room) => new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    ws.got = [];
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', app: 'gestureos-link', v: 2, room }));
    ws.onmessage = (e) => { if (typeof e.data === 'string' && e.data.includes('welcome')) resolve(ws); else ws.got.push(e.data); };
  });
  const other = 'f'.repeat(32);
  const [a, b, c] = await Promise.all([join(ROOM), join(ROOM), join(other)]);
  a.send(new Uint8Array([1, 2, 3]));
  await sleep(150);
  check('a frame reaches the rest of its room', b.got.length === 1);
  check('and not the sender', a.got.length === 0);
  check('and not another ward', c.got.length === 0);
  a.send('ping');
  await until(() => a.got.includes('pong'), 1000);
  check('it answers a ping at once', a.got.includes('pong'));
  [a, b, c].forEach((s) => s.close());
  await h.stop();
}

console.log('\n  Wi-Fi road');
{
  const h = await startHub();
  // A port that refuses, and a WebSocket server that is not a ward hub.
  const impostor = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  impostor.on('connection', (ws) => ws.on('message', () => ws.send('{"t":"welcome","app":"something-else"}')));
  await new Promise((r) => impostor.on('listening', r));
  const fake = `http://127.0.0.1:${impostor.address().port}`;
  const road = wifi(ROOM, ['http://127.0.0.1:9', fake, h.at]);
  road.start();
  await until(() => road.state === 'up');
  check('of three addresses, the real ward hub wins', road.state === 'up' && road.where?.includes(String(h.port)), road.where || road.detail);
  check('the one that worked is tried first next time', road.urls[0].includes(String(h.port)));
  road.stop();
  impostor.close();

  // Patient and nurse on the Wi-Fi road only.
  const p = link({ role: 'patient', ward: 'WARD7', bed: 'Bed 4', roads: roads({ wifi: wifi(ROOM, [h.at]) }) });
  const n = link({ role: 'nurse', ward: 'WARD7', name: 'Priya', roads: roads({ wifi: wifi(ROOM, [h.at]) }) });
  track(p, n);
  await until(() => p.list('nurse').length && n.list('patient').length);
  check('each side sees the other', p.list('nurse').length === 1 && n.list('patient')[0]?.bed === 'Bed 4');
  check('and knows which road it is on', n.list('patient')[0]?.roads.join() === 'wifi');
  const sent = p.alert(binding, 'open_palm');
  await until(() => n.got.some((m) => m.msg.id === sent.id) && p.delivered.length);
  check('an alert arrives', n.got.some((m) => m.msg.id === sent.id && m.road === 'wifi'));
  check('and the bed hears it was delivered', p.delivered[0]?.id === sent.id, JSON.stringify(p.delivered));
  n.acknowledge(sent.id);
  await until(() => p.got.some((m) => m.msg.type === 'ack'));
  check('the nurse\'s answer gets back to the bed', p.got.some((m) => m.msg.type === 'ack' && m.msg.of === sent.id && m.msg.name === 'Priya'));

  // Another ward on the same hub hears nothing.
  const stranger = link({ role: 'nurse', ward: 'WARD8', roads: roads({ wifi: wifi(deriveKeys('WARD8').room, [h.at]) }) });
  track(stranger);
  p.alert(binding, 'open_palm');
  await sleep(400);
  check('another ward on the same hub hears nothing', stranger.got.length === 0 && stranger.list().length === 0);

  // The hub goes away mid-shift and comes back on the same port.
  const port = h.port;
  await h.stop();
  await until(() => p.roads.wifi.state !== 'up', 9000);
  check('a lost hub is noticed', p.roads.wifi.state !== 'up', p.roads.wifi.state);
  const whileDown = p.alert(binding, 'open_palm');
  const h2 = await startHub(port);
  await until(() => n.got.some((m) => m.msg.id === whileDown.id), 15000);
  check('an alert sent while it was down arrives when it is back', n.got.some((m) => m.msg.id === whileDown.id));
  await until(() => p.delivered.some((d) => d.id === whileDown.id), 5000);
  check('and is confirmed', p.delivered.some((d) => d.id === whileDown.id));
  [p, n, stranger].forEach((l) => l.stop());
  await h2.stop();
}

console.log('\n  A hub that goes quiet without hanging up');
{
  // Welcomes, then never says another word: no close event will ever come.
  const mute = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  mute.on('connection', (ws) => ws.once('message', () => ws.send(JSON.stringify({ t: 'welcome', app: 'gestureos-link', v: 2 }))));
  await new Promise((r) => mute.on('listening', r));
  const road = wifi(ROOM, [`http://127.0.0.1:${mute.address().port}`]);
  road.start();
  await until(() => road.state === 'up', 3000);
  const upAt = Date.now();
  await until(() => road.state !== 'up', 12000);
  check('silence is treated as a dead road within seconds', road.state !== 'up' && Date.now() - upAt < 11000, `${Date.now() - upAt} ms`);
  road.stop();
  mute.close();
}

console.log('\n  The internet road and the head start');
{
  const bus = new Bus();
  const h = await startHub();
  const p = link({ role: 'patient', ward: 'WARD7', roads: roads({ wifi: wifi(ROOM, [h.at]), internet: bus.road() }) });
  track(p);
  const began = Date.now();
  await until(() => p.roads.internet.startedAt, 3000);
  check('with a ward hub in reach, the internet waits its head start', p.roads.internet.startedAt - began >= 1400, `${p.roads.internet.startedAt - began} ms`);
  const lone = link({ role: 'nurse', ward: 'WARD7', roads: roads({ wifi: wifi(ROOM, ['http://127.0.0.1:9']), internet: bus.road() }) });
  track(lone);
  const t0 = Date.now();
  await until(() => lone.roads.internet.startedAt, 3000);
  check('when every direct road has failed it does not wait', lone.roads.internet.startedAt - t0 < 1400, `${lone.roads.internet.startedAt - t0} ms`);
  const nurseAway = link({ role: 'nurse', ward: 'WARD7', network: 'internet', roads: roads({ internet: bus.road() }) });
  track(nurseAway);
  await until(() => nurseAway.list('patient').length);
  const sent = p.alert(binding, 'open_palm');
  await until(() => nurseAway.got.some((m) => m.msg.id === sent.id));
  check('a nurse who is only on the internet is paged', nurseAway.got.some((m) => m.msg.id === sent.id && m.road === 'internet'));
  [p, lone, nurseAway].forEach((l) => l.stop());
  await h.stop();
}

console.log('\n  Bridging: no road in common');
{
  // A bed on a ward LAN with no internet, a nurse on mobile data, and one
  // device (the station PC) on both.
  const bus = new Bus();
  const h = await startHub();
  const bed = link({ role: 'patient', ward: 'WARD7', bed: 'Bed 2', network: 'ward', roads: roads({ wifi: wifi(ROOM, [h.at]) }) });
  const station = link({ role: 'nurse', ward: 'WARD7', name: 'Desk', roads: roads({ wifi: wifi(ROOM, [h.at]), internet: bus.road() }) });
  const away = link({ role: 'nurse', ward: 'WARD7', name: 'Dr Rao', network: 'internet', roads: roads({ internet: bus.road() }) });
  track(bed, station, away);
  await until(() => away.list('patient').length && bed.list('nurse').length === 2, 10000);
  check('the nurse away can see the bed', away.list('patient')[0]?.bed === 'Bed 2');
  const sent = bed.alert(binding, 'open_palm');
  await until(() => away.got.some((m) => m.msg.id === sent.id));
  check('and is paged by it', away.got.some((m) => m.msg.id === sent.id));
  away.acknowledge(sent.id);
  await until(() => bed.got.some((m) => m.msg.type === 'ack' && m.msg.of === sent.id));
  check('the answer from away reaches the bed', bed.got.some((m) => m.msg.type === 'ack' && m.msg.name === 'Dr Rao'));
  const count = station.got.filter((m) => m.msg.id === sent.id).length;
  check('the station still sees it once, not twice', count === 1, `${count}`);
  [bed, station, away].forEach((l) => l.stop());
  await h.stop();
}

console.log('\n  A lost receipt');
{
  const bus = new Bus();
  const p = link({ role: 'patient', ward: 'WARD7', network: 'internet', roads: roads({ internet: bus.road() }) });
  const n = link({ role: 'nurse', ward: 'WARD7', network: 'internet', roads: roads({ internet: bus.road() }) });
  track(p, n);
  // Eat the first receipt the nurse sends.
  const send = n.roads.internet.send.bind(n.roads.internet);
  let eaten = 0;
  n.roads.internet.send = (bytes) => {
    try { if (open(n.key, bytes).type === 'receipt' && !eaten) { eaten += 1; return true; } } catch { /* */ }
    return send(bytes);
  };
  const sent = p.alert(binding, 'open_palm');
  await until(() => p.delivered.length, 8000);
  check('the alert is re-sent and confirmed', eaten === 1 && p.delivered[0]?.id === sent.id);
  check('the nurse rang once', n.got.filter((m) => m.msg.id === sent.id).length === 1);
  [p, n].forEach((l) => l.stop());
}

console.log('\n  Nobody there');
{
  const p = link({ role: 'patient', ward: 'WARD7', roads: roads({}) });
  track(p);
  const sent = p.alert(binding, 'open_palm');
  check('an alert with no road up is kept, not dropped', p.outbox.has(sent.id));
  // Pretend 16 s have passed.
  p.outbox.get(sent.id).firstAt -= 16_000;
  p.flush();
  check('after 15 s the bed is told it has not got through', p.late.some((m) => m.id === sent.id && !m.giveUp));
  check('and it keeps trying', p.outbox.has(sent.id));
  p.stop();
}

for (const l of open_) { try { l.stop(); } catch { /* */ } }
console.log(`\n  ${failures ? `\x1b[31m${failures} failed\x1b[0m, ` : ''}${passed} passed\n`);
process.exit(failures ? 1 : 0);
