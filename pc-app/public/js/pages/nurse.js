/**
 * Nurse station: the other end of the ward.
 *
 * Alerts arrive over the link, sort by severity, ring according to level, and
 * clear for everyone once one person answers.
 */
import { ROAD_NAMES } from '../core/link.js';
import { store, wardSettings, openLink, paintRoads, inApp } from '../core/ward.js';
import { LEVELS } from '../core/vocabulary.js';
import { Chime, vibrate } from '../core/ui.js';

const $ = (s) => document.querySelector(s);
const pill = (el, state, text) => { el.className = `pill ${state}`; el.textContent = text; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

const q = new URLSearchParams(location.search);
const { ward, network } = wardSettings();
if (!ward) location.replace('/');
let name = store.get('gestureos:nurse', '');
let sound = store.get('gestureos:sound', '1') === '1';

const chime = new Chime();
const alerts = new Map();   // id -> alert record
try { for (const a of JSON.parse(store.get('gestureos:alerts', '[]'))) alerts.set(a.id, a); } catch { /* */ }
const persist = () => store.set('gestureos:alerts', JSON.stringify([...alerts.values()].slice(-50)));

/* ------------------------------- link ------------------------------- */
const net = openLink({ role: 'nurse', ward, network, name });

function paintLink(state = net.roadStates()) {
  paintRoads({ strip: $('#roads'), line: $('#ward-line') }, ward, state);
  const beds = net.list('patient').length;
  pill($('#pill-link'), beds ? 'ok' : state.best ? 'warn' : 'bad', beds ? `${beds} bed${beds === 1 ? '' : 's'}` : state.best ? 'No beds yet' : 'Offline');
  paintBeds();
}
net.on('roads', paintLink);
net.on('peer', () => paintLink());
net.on('message', ({ msg, road, hop }) => {
  if (msg.type === 'alert') return onAlert(msg, road, hop);
  if (msg.type === 'retract') return settle(msg.of, { retracted: true });
  if (msg.type === 'ack') return settle(msg.of, { handledBy: msg.name || 'Another nurse' });
});

/* ------------------------------ alerts ------------------------------ */
function onAlert(msg, road, hop) {
  if (alerts.has(msg.id)) return;
  const a = { id: msg.id, bed: msg.bed || 'Bed', level: msg.level, title: msg.title, detail: msg.detail, icon: msg.icon, ts: msg.ts, road, hop, test: !!msg.test, handledBy: null, retracted: false };
  alerts.set(a.id, a);
  persist(); paint();
  ring(a);
  notify(a);
}
function settle(id, patch) {
  const a = alerts.get(id);
  if (!a) return;
  Object.assign(a, patch);
  persist(); paint(); stopRinging();
  try { window.GestureOSAndroid?.clear?.(id); } catch { /* */ }
}
function acknowledge(id) {
  const a = alerts.get(id);
  if (!a || a.handledBy) return;
  a.handledBy = name || 'You';
  persist(); paint(); stopRinging();
  try { window.GestureOSAndroid?.clear?.(id); } catch { /* */ }
  net.acknowledge(id);
}

let ringTimer = 0;
function ring(a) {
  if (!sound) return;
  chime.unlock();
  chime.play(a.level);
  vibrate(a.level);
  clearInterval(ringTimer);
  if (a.level === 'critical') {
    ringTimer = setInterval(() => {
      const open = [...alerts.values()].some((x) => x.level === 'critical' && !x.handledBy && !x.retracted);
      if (!open) return stopRinging();
      chime.play('critical'); vibrate('critical');
    }, 2500);
  }
}
function stopRinging() { clearInterval(ringTimer); ringTimer = 0; }

function notify(a) {
  // The app posts a real notification (lock-screen takeover for an emergency).
  if (window.GestureOSAndroid?.alert) { try { window.GestureOSAndroid.alert(JSON.stringify(a)); } catch { /* */ } return; }
  if (!document.hidden || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const n = new Notification(`${a.icon} ${a.bed}: ${a.title}`, { body: a.detail, tag: a.id, requireInteraction: a.level === 'critical', silent: !sound });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* */ }
}

/* ------------------------------- paint ------------------------------- */
const list = $('#alerts'), empty = $('#empty');
function paint() {
  const rows = [...alerts.values()].sort((x, y) => {
    const ox = x.handledBy || x.retracted ? 1 : 0, oy = y.handledBy || y.retracted ? 1 : 0;
    if (ox !== oy) return ox - oy;
    const rx = LEVELS[x.level]?.rank ?? 0, ry = LEVELS[y.level]?.rank ?? 0;
    if (ox === 0 && rx !== ry) return ry - rx;
    return y.ts - x.ts;
  });
  empty.hidden = rows.length > 0;
  const keep = new Set(rows.map((a) => a.id));
  for (const el of [...list.children]) if (!keep.has(el.dataset.id)) el.remove();
  for (const a of rows) {
    let el = list.querySelector(`[data-id="${CSS.escape(a.id)}"]`);
    if (!el) { el = document.createElement('article'); el.dataset.id = a.id; }
    el.innerHTML = cardHtml(a);
    el.className = `alert ${a.level}${a.handledBy || a.retracted ? ' handled' : ''}`;
    list.append(el);   // appending in sort order is the reorder
  }
  const by = net.stats.by;
  $('#m-stats').textContent = `${net.stats.received} in · USB ${by.usb} · Wi‑Fi ${by.wifi} · Internet ${by.internet}`;
}
function cardHtml(a) {
  const status = a.retracted ? 'Withdrawn by patient' : a.handledBy ? (a.handledBy === 'You' ? 'You’re on the way' : `${esc(a.handledBy)} is on the way`) : null;
  const road = ROAD_NAMES[a.road] ? `via ${ROAD_NAMES[a.road]}` : 'this device';
  const hop = Number.isFinite(a.hop) && a.hop >= 0 && a.hop < 2000 ? ` · ${a.hop} ms` : '';
  return `
    <div class="glyph">${esc(a.icon)}</div>
    <div class="body">
      <div class="top"><span class="bedname">${esc(a.bed)}</span><span class="what">${esc(a.title)}</span></div>
      <div class="detail">${esc(a.detail)}</div>
      <div class="meta"><span>${clock(a.ts)}</span><span>${road}${hop}</span>${status ? `<span>${status}</span>` : ''}${a.test ? '<span>test</span>' : ''}</div>
      <div class="actions"><button class="btn primary" data-ack="${esc(a.id)}">I'm on my way</button></div>
    </div>`;
}
list.addEventListener('click', (e) => { const b = e.target.closest('[data-ack]'); if (b) acknowledge(b.dataset.ack); });
$('#clear-handled').addEventListener('click', () => { for (const [id, a] of alerts) if (a.handledBy || a.retracted) alerts.delete(id); persist(); paint(); });

function paintBeds() {
  const beds = net.list('patient').sort((a, b) => String(a.bed).localeCompare(String(b.bed)));
  $('#bed-count').textContent = beds.length ? `${beds.length} online` : '';
  $('#beds').innerHTML = beds.length
    ? beds.map((p) => `<div class="bed${p.camera === false ? ' blind' : ''}"><div class="name">${esc(p.bed || 'Bed')}</div><div class="caption">${p.camera === false ? 'Camera off' : 'Watching'} · ${p.roads.map((r) => ROAD_NAMES[r]).join(' + ')}</div></div>`).join('')
    : `<div class="footnote">Open <b>Bedside</b> on a device with a camera, using ward code <b class="mono">${esc(ward)}</b>.</div>`;
}

/* -------------------------------- menu -------------------------------- */
const menu = $('#menu'), scrim = $('#scrim');
const openMenu = () => { menu.classList.add('show'); scrim.classList.add('show'); chime.unlock(); if (!inApp()) window.Notification?.requestPermission?.(); };
const closeMenu = () => { menu.classList.remove('show'); scrim.classList.remove('show'); };
$('#open-menu').addEventListener('click', openMenu);
$('#close-menu').addEventListener('click', closeMenu);
scrim.addEventListener('click', closeMenu);
$('#m-name').value = name;
$('#m-name').addEventListener('change', (e) => { name = e.target.value.trim(); store.set('gestureos:nurse', name); net.setName(name); });
const paintSound = () => { $('#m-sound').setAttribute('aria-checked', String(sound)); pill($('#pill-sound'), sound ? 'ok' : 'warn', sound ? 'Sound on' : 'Silent'); };
$('#m-sound').addEventListener('click', () => { sound = !sound; store.set('gestureos:sound', sound ? '1' : '0'); paintSound(); if (!sound) stopRinging(); });
$('#pill-sound').addEventListener('click', () => $('#m-sound').click());
$('#m-test').addEventListener('click', () => {
  const m = net.test();
  onAlert({ ...m, bed: 'Nurse station' }, 'local', 0);
});

/**
 * Leaving a ward: two taps, and complete. The link closes, the ward code goes,
 * and the alert history goes with it, because that history is patient
 * information and should not sit on a phone that has left. Name and sound stay.
 */
{
  const btn = $('#m-leave'), cap = $('#m-leave-cap');
  let armed = false;
  const disarm = () => { armed = false; btn.textContent = 'Leave'; cap.textContent = 'Stops alerts and clears this phone'; };
  btn.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      btn.textContent = 'Yes, leave';
      cap.textContent = `This phone stops receiving ward ${ward} and its alert history is deleted.`;
      setTimeout(() => { if (armed) disarm(); }, 6000);
      return;
    }
    btn.disabled = true;
    stopRinging();
    try { net.stop(); } catch { /* already down */ }
    try { window.GestureOSAndroid?.leave?.(); } catch { /* */ }
    for (const k of ['gestureos:ward', 'gestureos:alerts', 'gestureos:bed']) store.drop(k);
    location.replace('/');
  });
  btn.addEventListener('blur', disarm);
}

if (q.has('demo') && alerts.size === 0) {
  // Sample cards for a screenshot or a walkthrough. Marked "test" on the card.
  const t = Date.now();
  onAlert({ id: 'demo-1', bed: 'Bed 4', level: 'critical', title: 'EMERGENCY', detail: 'Patient is signalling for immediate help', icon: '🚨', ts: t - 20000, test: true }, 'wifi', 2);
  onAlert({ id: 'demo-2', bed: 'Bed 2', level: 'routine', title: 'Has a request', detail: 'Water, bathroom, position change or similar', icon: '💧', ts: t - 95000, test: true }, 'internet', 14);
  stopRinging();
}
paintSound(); paint(); paintLink();
document.addEventListener('pointerdown', () => chime.unlock(), { once: true });
navigator.wakeLock?.request('screen').catch(() => {});

/* ------------------------- the app shell hooks ------------------------- */

// "I'm on my way", pressed on a lock screen: the notification is native, the
// ward link lives here, so the Android shell calls back into the page.
window.__gestureosAck = (id) => acknowledge(id);
// Tell the shell this page is the live nurse station, for the boot service.
try { window.GestureOSAndroid?.joined?.(ward, 'nurse'); } catch { /* older shell */ }

// Installable, and opens to a working screen when the Wi-Fi wobbles. Not in
// the app, which has a foreground service for that.
if ('serviceWorker' in navigator && !inApp()) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* http origins without a SW still work */ });
}
