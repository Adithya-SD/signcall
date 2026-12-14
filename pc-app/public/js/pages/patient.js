/**
 * Bedside screen: camera in, alerts out.
 *
 * The recognition pipeline is unchanged from the tested core: source →
 * prepare → MediaPipe → pick hand → One Euro smoothing → classify → quality
 * gate → hold-to-confirm stabiliser → fire. This file only wires it to a
 * screen and to the ward link.
 */
import { createDetector } from '../core/vision.js';
import { classify, stillHolding } from '../core/gestures.js';
import { Stabilizer, MotionTracker } from '../core/stabilizer.js';
import { CARE_MODE, GESTURE_ART, LEVELS, GESTURE_LABELS } from '../core/vocabulary.js';
import { WebcamSource, BridgeSource } from '../core/source.js';
import { LandmarkFilter } from '../core/filter.js';
import { FramePrep, pickHand } from '../core/prepare.js';
import { measureLight, measureHand, assess, gainFor } from '../core/quality.js';
import { resizeCanvas, drawFrame, drawHand, drawHoldRing, drawBanner } from '../core/overlay.js';
import { ROAD_NAMES } from '../core/link.js';
import { store, wardSettings, openLink, paintRoads, inApp } from '../core/ward.js';
import { Chime } from '../core/ui.js';
import { Voice } from '../core/voice.js';

const $ = (s) => document.querySelector(s);
const pill = (el, state, text) => { el.className = `pill ${state}`; el.textContent = text; };

const { ward, network } = wardSettings();
if (!ward) location.replace('/');

const settings = {
  bed: store.get('gestureos:bed', 'Bed 1'),
  camera: store.get('gestureos:camera', ''),
  mirror: store.get('gestureos:mirror', '1') === '1',
  lowlight: store.get('gestureos:lowlight', '1') === '1',
  steady: store.get('gestureos:steady', '1') === '1',
  holdScale: Number(store.get('gestureos:hold', '1')) || 1,
  delegate: new URLSearchParams(location.search).get('delegate')?.toUpperCase() === 'CPU' ? 'CPU' : (store.get('gestureos:delegate', 'GPU') === 'CPU' ? 'CPU' : 'GPU'),
  network,
};

const state = {
  detector: null, source: null, camera: null, cameraOnline: false,
  lastLandmarks: null, lastResult: null, lastAlert: null, retractUntil: 0, sent: new Map(),
  // Used only by the graphics-path watchdog below.
  vision: null, seenHand: false, tried: 0, switching: false,
};

const bindings = CARE_MODE.bindings;
const chime = new Chime();
// Said out loud, not just drawn. A patient lying with their eyes shut, or
// without their glasses, still needs to know the alert went and that somebody
// is coming — those are the only two things spoken.
const voice = new Voice();
const motion = new MotionTracker();
const prep = new FramePrep();
const smoother = new LandmarkFilter({ minCutoff: 1.1, beta: 0.045 });
const stabilizer = new Stabilizer({
  bindingFor: (id) => bindings[id] ? { ...bindings[id], holdMs: Math.round(bindings[id].holdMs * settings.holdScale) } : null,
  motionLimit: 1.6,
});

const canvas = $('#stage');
const ctx = canvas.getContext('2d', { alpha: false });
const handArt = new Map();
for (const [g, src] of Object.entries(GESTURE_ART)) { if (src) { const i = new Image(); i.src = src; handArt.set(g, i); } }

/* ------------------------------ legend ------------------------------ */
const legend = $('#legend');
const meters = new Map();
for (const [id, b] of Object.entries(bindings)) {
  const el = document.createElement('div');
  el.className = `gest ${b.level}`;
  el.style.setProperty('--art', `url(${GESTURE_ART[id]})`);
  el.innerHTML = `<div class="art"></div><div><div class="name">${b.title}</div><div class="hint">${GESTURE_LABELS[id] || ''}</div></div><div class="meter"></div>`;
  legend.append(el);
  meters.set(id, el);
}
function paintLegend(outcome) {
  for (const [id, el] of meters) {
    const active = outcome?.candidate === id && outcome.progress > 0.02;
    el.classList.toggle('active', active);
    el.style.setProperty('--p', active ? outcome.progress.toFixed(3) : 0);
  }
}

/* ------------------------------ toast ------------------------------ */
const toast = $('#toast'), toastText = $('#toast-text'), toastCancel = $('#toast-cancel');
let toastTimer = 0;
function showToast(text, { colour = LEVELS.routine.colour, cancel = false, ms = 5000 } = {}) {
  toastText.textContent = text;
  toast.querySelector('.dot').style.background = colour;
  toastCancel.hidden = !cancel;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), ms);
}

/* ------------------------------- link ------------------------------- */
$('#bed-name').textContent = settings.bed;
const net = openLink({ role: 'patient', ward, network, bed: settings.bed });
function paintLink(roads = net.roadStates()) {
  paintRoads({ line: $('#ward-line') }, ward, roads);
  const nurses = net.list('nurse').length;
  if (nurses) pill($('#pill-link'), 'ok', `${nurses} nurse${nurses === 1 ? '' : 's'} · ${ROAD_NAMES[roads.best] || ''}`);
  else if (roads.best) pill($('#pill-link'), 'warn', 'No nurse yet');
  else pill($('#pill-link'), 'bad', 'Offline');
}
net.on('roads', paintLink);
net.on('peer', () => paintLink());
net.on('delivered', ({ id, rtt, road }) => {
  if (state.lastAlert?.id === id) showToast(`${state.lastAlert.title} · delivered in ${rtt} ms via ${ROAD_NAMES[road]}`, { colour: LEVELS[state.lastAlert.level].colour, cancel: Date.now() < state.retractUntil, ms: 6000 });
});
net.on('undelivered', (m) => showToast(
  m.giveUp ? `${m.title} could not be delivered` : `${m.title} has not reached a nurse yet — still trying`,
  { colour: LEVELS.critical.colour, ms: 10000 },
));
net.on('message', ({ msg }) => {
  if (msg.type === 'ack' && state.sent.has(msg.of)) {
    chime.confirm();
    showToast(`${msg.name || 'A nurse'} is on the way for “${state.sent.get(msg.of).title}”`, { colour: LEVELS.info.colour, ms: 8000 });
    voice.say('acked');
    if (state.lastAlert?.id === msg.of) state.retractUntil = 0;
  }
});
paintLink();

function fire(id) {
  const b = bindings[id];
  if (b.standDown) {
    if (state.lastAlert && Date.now() < state.retractUntil) return retractLast();
  }
  chime.unlock();
  chime.play(b.level);
  const msg = net.alert(b, id);
  state.lastAlert = msg;
  state.sent.set(msg.id, msg);
  state.retractUntil = b.retractWindowMs ? Date.now() + b.retractWindowMs : 0;
  showToast(`${b.title} — sending…`, { colour: LEVELS[b.level].colour, cancel: !!b.retractWindowMs, ms: 8000 });
  voice.say('sent');
}
function retractLast() {
  if (!state.lastAlert) return;
  net.retract(state.lastAlert.id);
  showToast(`${state.lastAlert.title} withdrawn`, { colour: LEVELS.info.colour });
  state.retractUntil = 0;
}
toastCancel.addEventListener('click', retractLast);

/* ------------------------------ camera ------------------------------ */
async function swapSource(source) {
  state.source?.stop();
  state.source = source;
  stabilizer.reset(); smoother.reset();
  source.on('status', ({ status, message }) => {
    state.cameraOnline = status === 'live' || status === 'streaming';
    if (status === 'error') pill($('#pill-camera'), 'bad', message || 'Camera error');
    else if (status === 'connecting') pill($('#pill-camera'), 'warn', 'Starting…');
    else pill($('#pill-camera'), state.cameraOnline ? 'ok' : 'warn', state.cameraOnline ? 'Camera live' : status);
    net.setCamera(state.cameraOnline);
  });
  try {
    await source.start();
    state.cameraOnline = true;
    pill($('#pill-camera'), 'ok', 'Camera live');
    net.setCamera(true);
  } catch (err) {
    // A camera that failed to open must say so on the screen. Swallowing this
    // leaves the pill on "Starting…" for ever, which reads as "still trying"
    // rather than "this will never work", and there is nothing to act on.
    state.cameraOnline = false;
    net.setCamera(false);
    const why = err?.message || String(err);
    const blocked = err?.name === 'NotAllowedError' || /denied|not allowed/i.test(why);
    const missing = err?.name === 'NotFoundError';
    pill($('#pill-camera'), 'bad', blocked ? 'Camera blocked' : missing ? 'No camera' : 'Camera failed');
    showToast(blocked ? 'Camera is blocked. Allow the camera for this page, then reload.'
      : missing ? 'No camera found. Plug one in, then reload.'
        : `Camera could not start: ${why}`, { colour: LEVELS.critical.colour, ms: 60000 });
    console.error('[bedside] camera failed to start', err);
  }
}

async function startCamera() {
  if (settings.camera.startsWith('bridge:')) {
    const cameraId = settings.camera.slice(7);
    const r = await fetch('/api/cameras').then((r) => r.ok ? r.json() : null).catch(() => null);
    state.camera = (r?.cameras || []).find((c) => c.id === cameraId) || null;
    return swapSource(new BridgeSource({ cameraId, name: state.camera?.name || cameraId, mirror: settings.mirror }));
  }
  state.camera = null;
  return swapSource(new WebcamSource({ deviceId: settings.camera || undefined }));
}

async function listCameras() {
  const sel = $('#s-camera');
  sel.innerHTML = '';
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    devs.forEach((d, i) => sel.append(new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
  } catch { /* */ }
  try {
    const r = await fetch('/api/cameras').then((r) => r.ok ? r.json() : null);
    for (const c of r?.cameras || []) sel.append(new Option(`${c.name} (IP)`, `bridge:${c.id}`));
  } catch { /* */ }
  if (!sel.options.length) sel.append(new Option('Default camera', ''));
  sel.value = settings.camera;
  if (sel.selectedIndex < 0) sel.selectedIndex = 0;
}

/* ------------------------------- loop ------------------------------- */
let lastTick = performance.now(), lastFrameId = -1, lightCheckAt = 0, light = { brightness: 0.5, contrast: 0.2 };
// How long the camera has been looking at nothing it can read as a hand.
// "Hold one hand up" is the right first thing to say and the wrong thing to
// keep saying: the commonest reason a raised hand is not seen is that it is
// too close for the palm detector to find, and the picture looks fine, so
// nothing on screen would ever tell you.
let noHandSince = 0;

function schedule() {
  if (document.hidden) setTimeout(tick, 66); else requestAnimationFrame(tick);
}
function tick() {
  const now = performance.now();
  const dt = now - lastTick; lastTick = now;
  try { frame(dt, now); } catch (e) { console.error(e); }
  schedule();
}

function frame(dt, now) {
  const { dpr } = resizeCanvas(canvas);
  const source = state.source;
  const raw = source?.getFrame();
  if (!raw) { step(dt, null, null); return; }

  if (now - lightCheckAt > 400) { lightCheckAt = now; light = measureLight(raw.image, raw.width, raw.height); }

  const f = prep.process(raw, { rotate: state.camera?.rotate || 0, mirror: false, gain: settings.lowlight ? gainFor(light.brightness) : null });
  const mirror = !!settings.mirror;
  ctx.save();
  if (mirror) { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
  const rect = drawFrame(ctx, f.image, f.width, f.height);
  ctx.restore();

  if (raw.id !== lastFrameId) {
    lastFrameId = raw.id;
    const detection = state.detector?.detect(f.image, now);
    if (detection) state.seenHand = true; else watchdog();
    const hand = pickHand(detection?.landmarks, f.width, f.height);
    state.lastLandmarks = hand ? smoother.apply(hand, now) : null;
    if (!hand) smoother.reset();
    state.lastResult = state.lastLandmarks ? classify(state.lastLandmarks, f.width, f.height) : null;
  }

  const v = step(dt, state.lastResult, f);
  if (state.lastLandmarks) {
    const id = state.lastResult?.top?.id;
    const colour = v.blocked ? '#ff9f0a' : (id && bindings[id] ? LEVELS[bindings[id].level].colour : '#ffffff');
    const shown = mirror ? state.lastLandmarks.map((p) => ({ ...p, x: 1 - p.x })) : state.lastLandmarks;
    const pts = drawHand(ctx, shown, rect, { colour, dpr, alpha: v.blocked ? 0.5 : 1 });
    const b = id ? bindings[id] : null;
    if (b && v.outcome.progress > 0.02 && !v.blocked) {
      drawHoldRing(ctx, { x: (pts[0].x + pts[9].x) / 2, y: (pts[0].y + pts[9].y) / 2 }, 44 * dpr, v.outcome.progress, { colour, dpr, label: b.icon, image: handArt.get(id) });
    }
  }
  if (v.banner) drawBanner(ctx, v.banner.text, { dpr, tone: v.banner.tone });
}

/**
 * The graphics path can start cleanly and then return nothing at all.
 *
 * On a number of Windows laptops the WebGL delegate builds without error,
 * reports "graph successfully started", and yet every frame comes back with
 * zero hands — no exception to catch, no warning, just a screen that never
 * finds a hand. Nothing in the app could tell you, because from the outside
 * that is indistinguishable from an empty room.
 *
 * So: if a long stretch of real frames never once produces a hand, stop
 * trusting the graphics path and rebuild on the processor. It is slower and
 * always works.
 *
 * The bar is deliberately high and the result is deliberately not remembered.
 * "No hand yet" is also what an empty bed looks like, and a phone propped up
 * facing a ceiling used to trip this in four seconds, drop to the slow path,
 * and then start there for ever after. A wrong guess must not outlive the
 * session that made it — only the settings switch writes the choice down.
 */
async function watchdog() {
  if (state.seenHand || state.switching || settings.delegate === 'CPU') return;
  if ((state.tried += 1) < 600) return;             // ~20 s of decoded frames
  state.switching = true;
  console.warn('[bedside] no hand in 600 frames on the GPU delegate — rebuilding on CPU for this session');
  pill($('#pill-camera'), 'warn', 'Switching…');
  showToast('Graphics mode found no hands — switching to processor mode', { colour: LEVELS.routine.colour, ms: 7000 });
  try {
    const fresh = await createDetector({ ...state.vision, maxHands: 2, delegate: 'CPU' });
    fresh.onTrouble = state.detector?.onTrouble || null;
    const old = state.detector;
    state.detector = fresh;
    try { old?.close(); } catch { /* already gone */ }
    settings.delegate = 'CPU';
    $('#s-cpu')?.setAttribute('aria-checked', 'true');
    pill($('#pill-camera'), 'ok', 'Camera');
  } catch (err) {
    console.error('[bedside] CPU rebuild failed', err);
    showToast('Hand recognition could not start. Reload the page.', { colour: LEVELS.urgent.colour, ms: 12000 });
  }
}

function step(dt, result, f) {
  const wall = Date.now();
  const hasHand = !!result;
  const hand = hasHand && f ? measureHand(result.features, f.width, f.height) : null;
  const quality = assess({ light, hand, hasHand });
  const speed = motion.update(result?.features.centre || null, result?.features.scale || 1, performance.now());

  if (hasHand && !quality.ok) {
    const outcome = stabilizer.update({ dt, present: true, confident: false, top: null, motion: speed, now: wall });
    paintLegend(outcome);
    return { outcome, blocked: true, banner: { text: quality.reason.title, tone: 'warn' } };
  }
  const outcome = stabilizer.update({
    dt, present: hasHand, confident: !!result?.confident,
    holding: stillHolding(result, stabilizer.candidate),
    top: result?.top || null, motion: settings.steady ? speed : 0, now: wall,
  });
  if (outcome.fired) fire(outcome.fired);
  paintLegend(outcome);
  if (hasHand) noHandSince = 0;
  else if (!noHandSince) noHandSince = wall;

  let banner = null;
  if (!hasHand && state.cameraOnline) {
    const waiting = wall - noHandSince;
    banner = waiting > 6000
      ? { text: 'Still no hand — move back so your whole hand fits in the picture', tone: 'warn' }
      : { text: 'Hold one hand up, palm to the camera, about arm’s length away', tone: 'neutral' };
  } else if (outcome.state === 'unsteady') {
    banner = { text: 'Hold still', tone: 'warn' };
  }
  return { outcome, blocked: false, banner };
}

/* ----------------------------- settings ----------------------------- */
const sheet = $('#settings'), scrim = $('#scrim');
const openSheet = () => { sheet.classList.add('show'); scrim.classList.add('show'); listCameras(); };
const closeSheet = () => { sheet.classList.remove('show'); scrim.classList.remove('show'); };
$('#open-settings').addEventListener('click', openSheet);
$('#close-settings').addEventListener('click', closeSheet);
scrim.addEventListener('click', closeSheet);

const sw = (id, key, apply) => {
  const el = $(id);
  el.setAttribute('aria-checked', String(settings[key]));
  el.addEventListener('click', () => { settings[key] = !settings[key]; el.setAttribute('aria-checked', String(settings[key])); store.set(`gestureos:${key}`, settings[key] ? '1' : '0'); apply?.(); });
};
sw('#s-mirror', 'mirror'); sw('#s-lowlight', 'lowlight'); sw('#s-steady', 'steady');
$('#s-cpu').setAttribute('aria-checked', String(settings.delegate === 'CPU'));
$('#s-cpu').addEventListener('click', () => {
  const cpu = settings.delegate !== 'CPU';
  store.set('gestureos:delegate', cpu ? 'CPU' : 'GPU');
  location.reload();
});
/**
 * Leaving a ward, from the bed.
 *
 * The same need as on the nurse's phone: a device has to be able to get out of
 * a ward without clearing site data. Here it also releases the camera, because
 * a bedside device that has left the ward has no business still watching the
 * room.
 *
 * Two taps, since a mis-tap in the middle of a shift would leave a patient with
 * no way to call anyone.
 */
{
  const btn = $('#s-leave'), cap = $('#s-leave-cap');
  let armed = false;
  const disarm = () => { armed = false; btn.textContent = 'Leave'; cap.textContent = 'Stops signalling from this bed'; };
  btn.addEventListener('click', () => {
    if (!armed) {
      armed = true;
      btn.textContent = 'Yes, leave';
      cap.textContent = `This bed stops signalling ward ${ward}, and the camera is turned off.`;
      setTimeout(() => { if (armed) disarm(); }, 6000);
      return;
    }
    btn.disabled = true;
    try { state.source?.stop(); } catch { /* already stopped */ }
    try { state.detector?.close(); } catch { /* already closed */ }
    try { net.stop(); } catch { /* already down */ }
    try { window.GestureOSAndroid?.leave?.(); } catch { /* */ }
    store.drop('gestureos:ward');
    location.replace('/');
  });
  btn.addEventListener('blur', disarm);
}

/**
 * The pairing codes, in the settings sheet.
 *
 * They are on the entry screen too, but a bedside device is set up once and
 * then left alone. The moment a second nurse needs adding is exactly the
 * moment nobody wants to navigate back out and retype the ward code — and on
 * a screen a patient depends on, leaving to look something up is not free.
 *
 * The address has to be one a phone can actually reach, which is never the
 * localhost this page is usually opened on, so the server is asked for its
 * addresses on the network. Without one — opened as a file, or the server
 * gone — the block simply stays hidden rather than showing a code that leads
 * nowhere.
 */
fetch('/api/config').then((r) => r.json()).then((cfg) => {
  const lan = (cfg.addresses || []).find((a) => !/\/\/(localhost|127\.)/.test(a));
  if (!lan) return;
  const url = `${lan}/nurse.html?ward=${encodeURIComponent(ward)}&net=${network}&server=${encodeURIComponent(lan)}`;
  // The second code uses a scheme only the app claims, so a phone that has it
  // installed lands in the app rather than being offered a list of browsers.
  const app = `gestureos://pair?server=${encodeURIComponent(lan)}&ward=${encodeURIComponent(ward)}`;
  $('#pair-qr').src = `/api/qr?text=${encodeURIComponent(url)}`;
  $('#pair-qr-app').src = `/api/qr?text=${encodeURIComponent(app)}`;
  $('#pair-url').textContent = url;
  $('#pair').hidden = false;
}).catch(() => { /* no server to pair against */ });

$('#s-bed').value = settings.bed;
$('#s-bed').addEventListener('change', (e) => { settings.bed = e.target.value.trim() || 'Bed 1'; store.set('gestureos:bed', settings.bed); $('#bed-name').textContent = settings.bed; net.setBed(settings.bed); });
// The app serves these pages from inside the APK: there is no ward computer
// behind it to bridge an IP camera.
if (inApp()) document.querySelector('details.buried').hidden = true;
$('#s-camera').addEventListener('change', (e) => { settings.camera = e.target.value; store.set('gestureos:camera', settings.camera); startCamera(); });
const holdCap = (v) => v < 0.85 ? 'Quicker' : v > 1.2 ? 'More deliberate' : 'Normal';
$('#s-hold').value = settings.holdScale; $('#s-hold-cap').textContent = holdCap(settings.holdScale);
$('#s-hold').addEventListener('input', (e) => { settings.holdScale = Number(e.target.value); store.set('gestureos:hold', settings.holdScale); $('#s-hold-cap').textContent = holdCap(settings.holdScale); });
$('#c-save').addEventListener('click', async () => {
  const body = { name: $('#c-name').value.trim(), url: $('#c-url').value.trim(), rotate: Number($('#c-rotate').value) };
  $('#c-status').textContent = 'Testing…';
  const r = await fetch('/api/cameras', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()).catch((e) => ({ error: e.message }));
  if (r.error) { $('#c-status').textContent = r.error; return; }
  $('#c-status').textContent = 'Added.';
  settings.camera = `bridge:${r.camera.id}`; store.set('gestureos:camera', settings.camera);
  await listCameras(); startCamera();
});

/**
 * Browsers refuse audio until someone has interacted with the page, and a
 * bedside screen is meant to be left alone for weeks. So the one tap it ever
 * gets is spent priming playback — and if that is refused, the screen says so
 * rather than leaving staff believing the room can speak when it cannot.
 */
function showSoundHint() {
  if (voice.blocked) showToast('Tap the screen once to let this device speak to the patient', { colour: LEVELS.routine.colour, ms: 9000 });
}
async function unlockVoice() {
  const ok = await voice.unlock();
  if (!ok) showSoundHint();
}

/**
 * Where the recognition files are: the ward computer says, the bedside app
 * carries its own copy, and the CDN is the last resort.
 */
async function visionFiles() {
  const cfg = await fetch('/api/config').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (cfg?.vision) return cfg.vision;
  const local = '/vendor/tasks-vision';
  const here = await fetch(`${local}/vision_bundle.mjs`).then((r) => r.ok).catch(() => false);
  if (here) return { bundle: `${local}/vision_bundle.mjs`, wasm: `${local}/wasm`, model: `${local}/hand_landmarker.task` };
  const CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
  return { bundle: `${CDN}/vision_bundle.mjs`, wasm: `${CDN}/wasm`, model: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task' };
}

/* ------------------------------- boot ------------------------------- */
(async () => {
  pill($('#pill-camera'), 'warn', 'Loading model…');
  const vision = await visionFiles();
  state.vision = vision;
  try { window.GestureOSAndroid?.joined?.(ward, 'patient'); } catch { /* older shell */ }
  try {
    state.detector = await createDetector({ ...vision, maxHands: 2, delegate: settings.delegate, onProgress: (m) => pill($('#pill-camera'), 'warn', m) });
    state.detector.onTrouble = (m) => showToast(`Recogniser: ${m}`, { colour: LEVELS.urgent.colour, ms: 8000 });
    console.info(`[bedside] detector ready (${settings.delegate})`);
  } catch (err) {
    // Without this the whole start-up promise rejects and the loop below is
    // never scheduled — a black screen with nothing on it to explain why.
    console.error('[bedside] the recogniser would not start', err);
    pill($('#pill-camera'), 'bad', 'No recogniser');
    showToast(`Hand recognition could not start: ${err.message}`, { colour: LEVELS.urgent.colour, ms: 15000 });
  }
  try { await startCamera(); } catch (err) { console.error('[bedside] camera', err); }
  await navigator.wakeLock?.request('screen').catch(() => {});
  document.addEventListener('pointerdown', () => { chime.unlock(); unlockVoice(); }, { once: true });
  voice.preload();
  showSoundHint();
  schedule();
})();

// Demo mode: with ?demo in the address, keys 1–7 fire the gestures in legend
// order, so the delivery path can be shown without a camera or a hand.
if (new URLSearchParams(location.search).has('demo')) {
  const order = Object.keys(bindings);
  document.addEventListener('keydown', (e) => {
    const i = Number(e.key) - 1;
    if (i >= 0 && i < order.length && !(e.target instanceof Element && e.target.matches('input,select'))) fire(order[i]);
  });
}
