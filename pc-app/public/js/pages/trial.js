/**
 * Accuracy test: the bedside pipeline with no network, and a script.
 *
 * It asks for each of the seven shapes in turn, gives the person a fixed
 * window to make it, and records what the real pipeline fired: the right
 * shape, a wrong one, or nothing. A separate 60 s run counts alerts fired
 * while the hand moves about with no intent to signal (false alarms).
 * Results stay in this browser (localStorage) and can be copied as text.
 */
import { createDetector } from '../core/vision.js';
import { classify, stillHolding } from '../core/gestures.js';
import { Stabilizer, MotionTracker } from '../core/stabilizer.js';
import { CARE_MODE, GESTURE_LABELS } from '../core/vocabulary.js';
import { WebcamSource } from '../core/source.js';
import { LandmarkFilter } from '../core/filter.js';
import { FramePrep, pickHand } from '../core/prepare.js';
import { measureLight, measureHand, assess, gainFor } from '../core/quality.js';
import { resizeCanvas, drawFrame, drawHand, drawHoldRing } from '../core/overlay.js';

const $ = (s) => document.querySelector(s);
const bindings = CARE_MODE.bindings;
const SHAPES = Object.keys(bindings);
const KEY = 'gestureos:trial';

const prep = new FramePrep();
const smoother = new LandmarkFilter({ minCutoff: 1.1, beta: 0.045 });
const motion = new MotionTracker();
// Same holds as the bedside; no cool-down, so every try starts fresh.
const stabilizer = new Stabilizer({
  bindingFor: (id) => (bindings[id] ? { ...bindings[id], cooldownMs: 0 } : null),
  motionLimit: 1.6,
});

let detector = null, source = null, lastFrameId = -1, light = { brightness: 0.5, contrast: 0.2 }, lightAt = 0;
let lastTick = performance.now(), result = null, landmarks = null, progress = 0;
let onFire = null;          // set while a try is running
let running = false;

const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
const save = (rows) => { try { localStorage.setItem(KEY, JSON.stringify(rows)); } catch { /* private window */ } };
let rows = load();

function render() {
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.cond}|${r.shape}`;
    const g = groups.get(k) || { cond: r.cond, shape: r.shape, right: 0, wrong: 0, miss: 0, t: [] };
    if (r.shape === 'free') { g.wrong += r.fires; g.t.push(r.secs); }
    else if (r.got === r.shape) { g.right++; g.t.push(r.secs); }
    else if (r.got) g.wrong++;
    else g.miss++;
    groups.set(k, g);
  }
  const body = $('#results tbody');
  body.innerHTML = '';
  for (const g of groups.values()) {
    const avg = g.shape === 'free' ? `${g.t.reduce((a, b) => a + b, 0)} s run` : (g.t.length ? (g.t.reduce((a, b) => a + b, 0) / g.t.length).toFixed(2) : '–');
    const tr = document.createElement('tr');
    const name = g.shape === 'free' ? 'Free movement (false alarms)' : (GESTURE_LABELS[g.shape] || g.shape);
    tr.innerHTML = `<td>${g.cond}</td><td>${name}</td><td>${g.shape === 'free' ? '' : g.right}</td><td>${g.wrong}</td><td>${g.shape === 'free' ? '' : g.miss}</td><td>${avg}</td>`;
    body.append(tr);
  }
  $('#raw').textContent = JSON.stringify(rows);
}

const prompt = (big, small, frac = 0) => {
  $('#p-big').textContent = big; $('#p-small').textContent = small;
  $('#p-bar').style.width = `${Math.round(frac * 100)}%`;
};
const wait = (ms, label, small) => new Promise((res) => {
  const t0 = performance.now();
  const id = setInterval(() => {
    const f = (performance.now() - t0) / ms;
    if (!running || f >= 1) { clearInterval(id); res(); return; }
    if (label) prompt(label, small, f);
  }, 50);
});

const HOW = {
  open_palm: 'all five fingers spread, palm to the camera',
  fist: 'close your hand into a fist',
  victory: 'peace sign: index and middle finger up',
  point_up: 'only the index finger up',
  thumb_up: 'thumbs up',
  thumb_down: 'thumbs down',
  ok_sign: 'thumb and index finger make a circle',
};
let nextResolve = null;
const waitNext = (big, small) => new Promise((res) => {
  prompt(big, small, 0);
  $('#next').hidden = false;
  nextResolve = () => { $('#next').hidden = true; nextResolve = null; res(); };
});

async function oneTry(shape, cond, winMs) {
  await waitNext(`Next: ${GESTURE_LABELS[shape] || shape}`, `${HOW[shape] || ''}. Get ready, then press Space or Next.`);
  if (!running) return;
  for (let n = 3; n > 0 && running; n--) {
    prompt(`${n}…`, `Get ready: ${GESTURE_LABELS[shape] || shape} — ${HOW[shape] || ''}`, (3 - n) / 3);
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!running) return;
  stabilizer.reset(); smoother.reset();
  const title = GESTURE_LABELS[shape] || shape;
  let got = null, secs = null;
  const t0 = performance.now();
  onFire = (id) => { if (!got) { got = id; secs = (performance.now() - t0) / 1000; } };
  while (running && !got && performance.now() - t0 < winMs) {
    prompt(`Show: ${title}`, `${HOW[shape] || ''} — hold still until the ring fills`, (performance.now() - t0) / winMs);
    await new Promise((r) => setTimeout(r, 50));
  }
  onFire = null;
  if (!running) return;
  rows.push({ cond, shape, got, secs: secs ? +secs.toFixed(2) : null, at: Date.now() });
  save(rows); render();
  const verdict = got === shape ? 'Right' : got ? `Wrong: read as ${GESTURE_LABELS[got] || got}` : 'Missed';
  prompt(verdict, 'Hand down.', 1);
  await new Promise((r) => setTimeout(r, 900));
}

async function runShapes() {
  if (!detector) return;
  running = true;
  const cond = $('#cond').value;
  const reps = Math.max(1, Math.min(20, +$('#reps').value || 5));
  const winMs = Math.max(3, Math.min(12, +$('#win').value || 6)) * 1000;
  // Shuffle the order so a person cannot just leave the hand in one shape.
  const order = [];
  for (let r = 0; r < reps; r++) order.push(...[...SHAPES].sort(() => Math.random() - 0.5));
  for (let i = 0; i < order.length && running; i++) {
    $('#status').textContent = `${cond} — try ${i + 1} of ${order.length}`;
    await oneTry(order[i], cond, winMs);
  }
  running = false;
  prompt('Done', 'Change the setting and run again, or press Copy results.');
  $('#status').textContent = 'Finished.';
}

async function runFree() {
  if (!detector) return;
  running = true;
  const cond = $('#cond').value;
  await waitNext('False-alarm check', 'For 60 s move your hand naturally but make NO signs. Press Space or Next to begin.');
  if (!running) return;
  stabilizer.reset();
  let fires = 0;
  const fired = [];
  onFire = (id) => { fires++; fired.push(id); };
  const ms = 60000;
  const t0 = performance.now();
  while (running && performance.now() - t0 < ms) {
    prompt('Move naturally', `Scratch, wave, reach, rest your hand — do NOT make the signs. Alerts so far: ${fires}`, (performance.now() - t0) / ms);
    await new Promise((r) => setTimeout(r, 100));
  }
  onFire = null;
  const secs = Math.round((performance.now() - t0) / 1000);
  rows.push({ cond, shape: 'free', fires, fired, secs, at: Date.now() });
  save(rows); render();
  running = false;
  prompt('Done', `${fires} alert(s) fired in ${secs} s of ordinary movement.`);
}

function frame(dt, now) {
  const canvas = $('#stage');
  resizeCanvas(canvas);
  const ctx = canvas.getContext('2d', { alpha: false });
  const raw = source?.getFrame();
  if (!raw) return;
  if (now - lightAt > 400) { lightAt = now; light = measureLight(raw.image, raw.width, raw.height); }
  const f = prep.process(raw, { rotate: 0, mirror: false, gain: gainFor(light.brightness) });
  ctx.save(); ctx.translate(canvas.width, 0); ctx.scale(-1, 1);
  const rect = drawFrame(ctx, f.image, f.width, f.height);
  ctx.restore();
  if (raw.id !== lastFrameId) {
    lastFrameId = raw.id;
    const det = detector.detect(f.image, now);
    const hand = pickHand(det?.landmarks, f.width, f.height);
    landmarks = hand ? smoother.apply(hand, now) : null;
    if (!hand) smoother.reset();
    result = landmarks ? classify(landmarks, f.width, f.height) : null;
  }
  const wall = Date.now();
  const hasHand = !!result;
  const handQ = hasHand ? measureHand(result.features, f.width, f.height) : null;
  const quality = assess({ light, hand: handQ, hasHand });
  const speed = motion.update(result?.features.centre || null, result?.features.scale || 1, now);
  let outcome;
  if (hasHand && !quality.ok) {
    outcome = stabilizer.update({ dt, present: true, confident: false, top: null, motion: speed, now: wall });
    $('#status').textContent = quality.reason.title;
  } else {
    outcome = stabilizer.update({
      dt, present: hasHand, confident: !!result?.confident,
      holding: stillHolding(result, stabilizer.candidate),
      top: result?.top || null, motion: speed, now: wall,
    });
  }
  if (outcome.fired && onFire) onFire(outcome.fired);
  progress = outcome.progress || 0;
  if (landmarks) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const shown = landmarks.map((p) => ({ ...p, x: 1 - p.x }));
    const pts = drawHand(ctx, shown, rect, { colour: '#3ea1ff', dpr, alpha: 1 });
    if (progress > 0.02) drawHoldRing(ctx, { x: (pts[0].x + pts[9].x) / 2, y: (pts[0].y + pts[9].y) / 2 }, 44 * dpr, progress, { colour: '#3ea1ff', dpr });
  }
}

function tick() {
  const now = performance.now();
  const dt = now - lastTick; lastTick = now;
  try { frame(dt, now); } catch (e) { console.error(e); }
  requestAnimationFrame(tick);
}

$('#start').addEventListener('click', () => { if (!running) runShapes(); });
$('#free').addEventListener('click', () => { if (!running) runFree(); });
$('#next').addEventListener('click', () => nextResolve?.());
document.addEventListener('keydown', (e) => { if (e.code === 'Space' && nextResolve) { e.preventDefault(); nextResolve(); } });
$('#stop').addEventListener('click', () => { running = false; onFire = null; nextResolve?.(); prompt('Stopped', 'Press Start to go again.'); });
$('#clear').addEventListener('click', () => { if (confirm('Clear all recorded results?')) { rows = []; save(rows); render(); } });
$('#copy').addEventListener('click', async () => {
  const text = [...$('#results').rows].map((r) => [...r.cells].map((c) => c.textContent).join('\t')).join('\n');
  try { await navigator.clipboard.writeText(text); $('#status').textContent = 'Copied.'; } catch { $('#status').textContent = 'Copy blocked — select the table instead.'; }
});

(async () => {
  render();
  const local = '/vendor/tasks-vision';
  const cfg = await fetch('/api/config').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const vision = cfg?.vision || { bundle: `${local}/vision_bundle.mjs`, wasm: `${local}/wasm`, model: `${local}/hand_landmarker.task` };
  try {
    detector = await createDetector({ ...vision, maxHands: 2, delegate: 'GPU' });
  } catch {
    detector = await createDetector({ ...vision, maxHands: 2, delegate: 'CPU' });
  }
  source = new WebcamSource({});
  try { await source.start(); $('#status').textContent = 'Ready. Light on your hand, then press Start.'; }
  catch (e) { $('#status').textContent = `Camera could not start: ${e?.message || e}`; }
  tick();
})();
