import fsSync from 'node:fs';
/**
 * Gesture classifier self-test.
 *
 * Builds synthetic hands from joint angles — the same quantities the
 * classifier measures — and checks each one is recognised as the pose it was
 * constructed to be. This is what keeps the thresholds honest: change one and
 * the poses it breaks fail here rather than in a hospital room.
 *
 * Run with:  npm test
 */

import { classify, GESTURE_IDS } from '../public/js/core/gestures.js';

const W = 640;
const H = 480;
const ORIGIN = { x: 300, y: 400 };  // wrist position, in pixels
const UNIT = 110;                    // wrist -> middle knuckle, in pixels

const rad = (deg) => (deg * Math.PI) / 180;
const unit = (deg) => ({ x: Math.cos(rad(deg)), y: Math.sin(rad(deg)) });
const rot = (v, deg) => ({
  x: v.x * Math.cos(rad(deg)) - v.y * Math.sin(rad(deg)),
  y: v.x * Math.sin(rad(deg)) + v.y * Math.cos(rad(deg)),
});
const add = (p, v, k = 1) => ({ x: p.x + v.x * k, y: p.y + v.y * k });

/**
 * Four landmarks for one finger, laid out to hit the requested joint angles.
 * Rotating the next segment by (180 - angle) puts the interior joint angle at
 * exactly `angle`, which is what the classifier reads back out.
 */
function finger(mcp, dirDeg, length, pipAngle, dipAngle, bendSign = 1) {
  const d0 = unit(dirDeg);
  const pip = add(mcp, d0, length * 0.45);
  const d1 = rot(d0, bendSign * (180 - pipAngle));
  const dip = add(pip, d1, length * 0.30);
  const d2 = rot(d1, bendSign * (180 - dipAngle));
  const tip = add(dip, d2, length * 0.25);
  return [mcp, pip, dip, tip];
}

function thumb(cmc, dirDeg, length, mcpAngle, ipAngle, bendSign = 1) {
  const d0 = unit(dirDeg);
  const mcp = add(cmc, d0, length * 0.42);
  const d1 = rot(d0, bendSign * (180 - mcpAngle));
  const ip = add(mcp, d1, length * 0.32);
  const d2 = rot(d1, bendSign * (180 - ipAngle));
  const tip = add(ip, d2, length * 0.30);
  return [cmc, mcp, ip, tip];
}

/** Screen coordinates: y grows downward, so "up" is -90 degrees. */
const UP = -90;

/** Knuckle positions for a hand held palm-to-camera, fingers up. */
function knuckles() {
  return {
    wrist: { x: 0, y: 0 },
    index: { x: -0.34 * UNIT, y: -0.94 * UNIT },
    middle: { x: 0.0 * UNIT, y: -1.0 * UNIT },
    ring: { x: 0.32 * UNIT, y: -0.94 * UNIT },
    pinky: { x: 0.60 * UNIT, y: -0.82 * UNIT },
    thumbCmc: { x: -0.36 * UNIT, y: -0.22 * UNIT },
  };
}

function assemble({ thumbPts, indexPts, middlePts, ringPts, pinkyPts, wrist }) {
  const points = [wrist, ...thumbPts, ...indexPts, ...middlePts, ...ringPts, ...pinkyPts];
  return points.map((p) => ({
    x: (ORIGIN.x + p.x) / W,
    y: (ORIGIN.y + p.y) / H,
    z: 0,
  }));
}

const STRAIGHT = [174, 172];
const FOLDED = [58, 62];
const L = 0.86 * UNIT;

function build(spec) {
  const k = knuckles();
  const dir = (name) => spec.dirs?.[name] ?? UP;
  const angles = (name) => spec[name] || FOLDED;
  const bend = spec.bendSign ?? -1; // curl toward the palm

  return assemble({
    wrist: k.wrist,
    thumbPts: spec.thumbPts || thumb(k.thumbCmc, spec.thumbDir ?? -140, L * 0.95, ...(spec.thumbAngles || [150, 160]), bend),
    indexPts: finger(k.index, dir('index'), L, ...angles('index'), bend),
    middlePts: finger(k.middle, dir('middle'), L, ...angles('middle'), bend),
    ringPts: finger(k.ring, dir('ring'), L * 0.95, ...angles('ring'), bend),
    pinkyPts: finger(k.pinky, dir('pinky'), L * 0.8, ...angles('pinky'), bend),
  });
}

/* ------------------------------- fixtures -------------------------------- */

const POSES = {
  open_palm: build({
    index: STRAIGHT, middle: STRAIGHT, ring: STRAIGHT, pinky: STRAIGHT,
    dirs: { index: -104, middle: -94, ring: -82, pinky: -66 },
    thumbDir: -152, thumbAngles: [168, 170],
  }),

  fist: build({
    index: FOLDED, middle: FOLDED, ring: FOLDED, pinky: FOLDED,
    // Thumb folded across the front of the fingers.
    thumbDir: -118, thumbAngles: [140, 120],
  }),

  victory: build({
    index: STRAIGHT, middle: STRAIGHT, ring: FOLDED, pinky: FOLDED,
    dirs: { index: -110, middle: -74 },
    thumbDir: -120, thumbAngles: [140, 125],
  }),

  point_up: build({
    index: STRAIGHT, middle: FOLDED, ring: FOLDED, pinky: FOLDED,
    dirs: { index: -92 },
    thumbDir: -122, thumbAngles: [142, 128],
  }),

  thumb_up: build({
    index: FOLDED, middle: FOLDED, ring: FOLDED, pinky: FOLDED,
    thumbDir: -96, thumbAngles: [172, 174],
  }),

  thumb_down: (() => {
    // The same hand, turned over: mirror every point through the wrist so the
    // thumb genuinely points down the image rather than being relabelled.
    const up = build({
      index: FOLDED, middle: FOLDED, ring: FOLDED, pinky: FOLDED,
      thumbDir: -96, thumbAngles: [172, 174],
    });
    const wrist = up[0];
    return up.map((p) => ({ x: p.x, y: wrist.y + (wrist.y - p.y) * (W / H) * (H / W), z: 0 }));
  })(),
};

/* ------------------ pinch poses need the tips brought together ----------- */

function pinched(otherAngles) {
  const hand = build({
    index: [140, 150], middle: otherAngles, ring: otherAngles, pinky: otherAngles,
    dirs: { index: -104 },
    thumbDir: -150, thumbAngles: [155, 150],
  });
  // Move the thumb tip onto the index tip, which is what a pinch actually is.
  const indexTip = hand[8];
  hand[4] = { x: indexTip.x + 0.012, y: indexTip.y + 0.008, z: 0 };
  return hand;
}

POSES.ok_sign = pinched(STRAIGHT);
POSES.pinch = pinched(FOLDED);

/* --------------------------------- run ----------------------------------- */

let failures = 0;
const width = 18;

console.log('\n  Gesture classifier self-test\n');

for (const [expected, landmarks] of Object.entries(POSES)) {
  const result = classify(landmarks, W, H);
  const got = result.top?.id ?? 'none';
  const ok = got === expected && result.confident;

  const bar = (v) => '█'.repeat(Math.round(v * 12)).padEnd(12, '·');
  const status = ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m';
  console.log(
    `  ${status}  ${expected.padEnd(width)} → ${got.padEnd(width)}` +
    ` score ${(result.top?.score ?? 0).toFixed(2)}  margin ${result.margin.toFixed(2)} ${bar(result.top?.score ?? 0)}`,
  );

  if (!ok) {
    failures += 1;
    const ranked = GESTURE_IDS
      .map((id) => [id, result.scores[id]])
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([id, s]) => `${id}=${s.toFixed(2)}`)
      .join('  ');
    console.log(`         all: ${ranked}`);
  }
}

/* A hand that is between shapes must be refused, not guessed at. */
const ambiguous = build({
  index: [118, 120], middle: [118, 120], ring: [118, 120], pinky: [118, 120],
  thumbDir: -130, thumbAngles: [140, 140],
});
const ambiguousResult = classify(ambiguous, W, H);
if (ambiguousResult.confident) {
  failures += 1;
  console.log(`  \x1b[31mFAIL\x1b[0m  half-curled hand should be refused, got ${ambiguousResult.top.id} @ ${ambiguousResult.top.score.toFixed(2)}`);
} else {
  console.log(`  \x1b[32mPASS\x1b[0m  ${'half-curled'.padEnd(width)} → refused (top ${ambiguousResult.top.score.toFixed(2)}, needs 0.62)`);
}

/* Scale invariance: the same pose far from the camera must score the same. */
const near = POSES.open_palm;
const far = near.map((p) => ({ x: 0.5 + (p.x - 0.5) * 0.35, y: 0.5 + (p.y - 0.5) * 0.35, z: 0 }));
const nearScore = classify(near, W, H).scores.open_palm;
const farScore = classify(far, W, H).scores.open_palm;
if (Math.abs(nearScore - farScore) > 0.06) {
  failures += 1;
  console.log(`  \x1b[31mFAIL\x1b[0m  scale invariance: near ${nearScore.toFixed(2)} vs far ${farScore.toFixed(2)}`);
} else {
  console.log(`  \x1b[32mPASS\x1b[0m  ${'scale invariance'.padEnd(width)} → near ${nearScore.toFixed(2)}, far ${farScore.toFixed(2)}`);
}

/* Mirroring must not change the answer: a left hand, or a mirrored view. */
const mirrored = POSES.victory.map((p) => ({ x: 1 - p.x, y: p.y, z: 0 }));
const mirroredTop = classify(mirrored, W, H).top?.id;
if (mirroredTop !== 'victory') {
  failures += 1;
  console.log(`  \x1b[31mFAIL\x1b[0m  mirrored victory read as ${mirroredTop}`);
} else {
  console.log(`  \x1b[32mPASS\x1b[0m  ${'mirror invariance'.padEnd(width)} → victory both ways`);
}


/* ========================================================================= *
 * Stabilizer: the part that decides an alert is real. These checks matter
 * more than the classifier ones — a false emergency in a hospital costs more
 * than a missed gesture, and every rule here exists to prevent one.
 * ========================================================================= */

const { Stabilizer } = await import('../public/js/core/stabilizer.js');

const BINDINGS = {
  open_palm: { holdMs: 1200, cooldownMs: 8000 },
  thumb_up: { holdMs: 700, cooldownMs: 0, repeatMs: 400 },
};

function makeStabilizer() {
  return new Stabilizer({ bindingFor: (id) => BINDINGS[id] || null, motionLimit: 1.6 });
}

/** Feeds `ms` of frames at 30fps and returns how many times it fired. */
function hold(stab, id, ms, { motion = 0, confident = true, clock } = {}) {
  const step = 33;
  let fires = 0;
  for (let t = 0; t < ms; t += step) {
    const out = stab.update({
      dt: step,
      present: true,
      confident,
      top: { id, score: 0.95 },
      motion,
      now: clock.now += step,
    });
    if (out.fired) fires += 1;
  }
  return fires;
}

function idle(stab, ms, clock) {
  const step = 33;
  for (let t = 0; t < ms; t += step) {
    stab.update({ dt: step, present: false, confident: false, top: null, motion: 0, now: clock.now += step });
  }
}

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  \x1b[32mPASS\x1b[0m  ${name}`);
  } else {
    failures += 1;
    console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

console.log('\n  Hold-to-confirm behaviour\n');

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  const fires = hold(stab, 'open_palm', 300, { clock });
  check('a brief flash of the gesture never fires', fires === 0, `fired ${fires}x in 300ms`);
}

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  const fires = hold(stab, 'open_palm', 2000, { clock });
  check('a full hold fires exactly once', fires === 1, `fired ${fires}x`);
}

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  hold(stab, 'open_palm', 2000, { clock });
  const again = hold(stab, 'open_palm', 4000, { clock });
  check('keeping the pose does not fire repeatedly', again === 0, `fired ${again}x more`);
}

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  hold(stab, 'open_palm', 2000, { clock });
  idle(stab, 1500, clock);
  const again = hold(stab, 'open_palm', 2000, { clock });
  check('re-signalling inside the cooldown is suppressed', again === 0, `fired ${again}x during cooldown`);
}

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  hold(stab, 'open_palm', 2000, { clock });
  idle(stab, 200, clock);
  clock.now += 9000; // past the 8s refractory period
  const again = hold(stab, 'open_palm', 2000, { clock });
  check('re-signalling after the cooldown works', again === 1, `fired ${again}x after cooldown`);
}

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  const fires = hold(stab, 'open_palm', 3000, { motion: 3.5, clock });
  check('a moving hand never fires', fires === 0, `fired ${fires}x while waving`);
}

{
  // Recognition flickers constantly in real rooms. Progress should survive a
  // dropped frame or two, so a patient is not punished for a passing shadow.
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  let fires = 0;
  for (let i = 0; i < 90; i++) {
    const out = stab.update({
      dt: 33,
      present: true,
      confident: i % 7 !== 0, // one frame in seven is lost
      top: { id: 'open_palm', score: 0.9 },
      motion: 0,
      now: clock.now += 33,
    });
    if (out.fired) fires += 1;
  }
  check('a flickering detection still completes', fires === 1, `fired ${fires}x across 3s of flicker`);
}

{
  // Sweeping through an intermediate shape must not bank progress toward it.
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  let fires = 0;
  for (let i = 0; i < 120; i++) {
    const id = i % 2 === 0 ? 'open_palm' : 'thumb_up';
    const out = stab.update({
      dt: 33, present: true, confident: true,
      top: { id, score: 0.9 }, motion: 0, now: clock.now += 33,
    });
    if (out.fired) fires += 1;
  }
  check('alternating between two gestures fires neither', fires === 0, `fired ${fires}x`);
}

{
  // Held controls are the one exception: they are meant to repeat.
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  const fires = hold(stab, 'thumb_up', 3000, { clock });
  check('a held volume gesture repeats', fires >= 5 && fires <= 9, `fired ${fires}x in 3s (expected 6-7)`);
}

/* ========================================================================= *
 * Threshold hysteresis. This reproduces the reported failure: a real hand
 * holding one pose whose score wobbles across the acquisition threshold. With
 * a single bar, progress builds and decays in step with the wobble and the
 * ring stutters forever without completing.
 * ========================================================================= */

const { stillHolding, SCORE_FLOOR } = await import('../public/js/core/gestures.js');

/** A classifier result whose winning score is whatever we say it is. */
function resultWith(id, score, runnerUp = 0.1) {
  const scores = { open_palm: 0, fist: 0, victory: 0, thumb_up: 0, thumb_down: 0, point_up: 0, ok_sign: 0, pinch: 0 };
  scores[id] = score;
  scores[id === 'fist' ? 'open_palm' : 'fist'] = runnerUp;
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  return {
    scores,
    top: { id: ranked[0][0], score: ranked[0][1] },
    margin: ranked[0][1] - ranked[1][1],
    confident: ranked[0][1] >= SCORE_FLOOR && ranked[0][1] - ranked[1][1] >= 0.10,
  };
}

{
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  let fires = 0;
  let stutters = 0;
  let lastProgress = 0;

  // 4 seconds of a held fist whose score oscillates 0.52 <-> 0.72 about once
  // every six frames — well inside what a steady hand really produces.
  for (let i = 0; i < 120; i++) {
    const score = i % 6 < 3 ? 0.72 : 0.52;
    const result = resultWith('open_palm', score);
    const out = stab.update({
      dt: 33,
      present: true,
      confident: result.confident,
      holding: stillHolding(result, stab.candidate),
      top: result.top,
      motion: 0,
      now: clock.now += 33,
    });
    if (out.fired) fires += 1;
    if (out.progress < lastProgress - 0.001 && !out.fired) stutters += 1;
    lastProgress = out.fired ? 0 : out.progress;
  }

  check('a pose whose score wobbles over the threshold still completes', fires === 1, `fired ${fires}x`);
  check('and its progress never goes backwards while held', stutters === 0, `${stutters} stutters`);
}

{
  // The loosened bar must not become a way in: a genuinely ambiguous hand,
  // never acquired in the first place, still has to be refused.
  const clock = { now: 1_000_000 };
  const stab = makeStabilizer();
  let fires = 0;
  for (let i = 0; i < 150; i++) {
    const result = resultWith('open_palm', 0.5, 0.44); // never confident
    const out = stab.update({
      dt: 33,
      present: true,
      confident: result.confident,
      holding: stillHolding(result, stab.candidate),
      top: result.top,
      motion: 0,
      now: clock.now += 33,
    });
    if (out.fired) fires += 1;
  }
  check('a pose that never once clears the bar is still refused', fires === 0, `fired ${fires}x`);
}

/* ========================================================================= *
 * Real loop timing. The render loop runs at 60fps; cameras do not. Whatever
 * happens on the ticks in between must not be read as the hand going away —
 * that alone is enough to drain progress faster than holding rebuilds it, and
 * it is invisible in any test that feeds one sample per frame.
 * ========================================================================= */

/**
 * @param {number} cameraFps   how often genuinely new pixels arrive
 * @param {number} dropEvery   every Nth camera frame the tracker finds nothing
 *                             (0 = never)
 * @param {boolean} blankBetween  report "no hand" on ticks with no new pixels,
 *                             the way a source that returns nothing on a
 *                             repeat frame would
 */
function runLoop({ cameraFps, dropEvery = 0, seconds = 3, blankBetween = false }) {
  const clock = { now: 2_000_000 };
  const stab = makeStabilizer();
  const tickMs = 1000 / 60;
  const cameraPeriod = 1000 / cameraFps;

  let fires = 0;
  let sinceFrame = Infinity;
  let cameraFrames = 0;
  let held = null;   // the last classification, reused between camera frames

  for (let t = 0; t < seconds * 1000; t += tickMs) {
    clock.now += tickMs;
    sinceFrame += tickMs;

    if (sinceFrame >= cameraPeriod) {
      sinceFrame = 0;
      cameraFrames += 1;
      const lost = dropEvery > 0 && cameraFrames % dropEvery === 0;
      held = lost ? null : { id: 'open_palm', score: 0.9 };
    }

    // On a tick with no new pixels the last classification still stands: the
    // hand has not moved because the camera has not looked again.
    const sample = blankBetween && sinceFrame > 0 ? null : held;

    const out = stab.update({
      dt: tickMs,
      present: !!sample,
      confident: !!sample,
      holding: false,
      top: sample,
      motion: 0,
      now: clock.now,
    });
    if (out.fired) fires += 1;
  }
  return fires;
}

console.log('\n  Loop timing\n');

check('a 30fps webcam under a 60fps loop still fires',
  runLoop({ cameraFps: 30 }) === 1, `fired ${runLoop({ cameraFps: 30 })}x`);

check('a 12fps bridged camera still fires',
  runLoop({ cameraFps: 12 }) === 1, `fired ${runLoop({ cameraFps: 12 })}x`);

check('an occasional lost frame does not stop it',
  runLoop({ cameraFps: 30, dropEvery: 5 }) === 1, `fired ${runLoop({ cameraFps: 30, dropEvery: 5 })}x`);

check('a hand genuinely lowered does not fire',
  runLoop({ cameraFps: 30, dropEvery: 1 }) === 0, `fired ${runLoop({ cameraFps: 30, dropEvery: 1 })}x`);

// The failure that was actually reported: a camera slower than the render
// loop, where every in-between tick claimed there was no hand. Progress drained
// on those ticks faster than the real ones could rebuild it, so a correctly
// recognised gesture filled and emptied forever without ever triggering.
check('ticks with no new pixels do not drain a held gesture',
  runLoop({ cameraFps: 30, blankBetween: true }) === 1,
  `fired ${runLoop({ cameraFps: 30, blankBetween: true })}x`);

/* ========================= how much to remember ========================= */

console.log('\n  Vocabulary');

const {
  VOCABULARIES, DEFAULT_VOCABULARY, vocabularyById, gestureEnabled, orderedBindings, CARE_MODE,
} = await import('../public/js/core/vocabulary.js');

// The single most consequential default in the system. A patient who is
// post-anaesthetic, medicated or frightened cannot hold a seven-symbol
// alphabet, and shipping the full set by default would quietly assume they can.
check('the default asks the patient to remember exactly one thing',
  vocabularyById(DEFAULT_VOCABULARY).gestures.length === 1,
  `${vocabularyById(DEFAULT_VOCABULARY).gestures.length} gestures`);

check('and that one thing is raising a hand',
  vocabularyById(DEFAULT_VOCABULARY).gestures[0] === 'open_palm');

// Raising a hand for help is close to a reflex rather than a code, so it has
// to survive every tier. A preset that dropped it would leave a patient with a
// vocabulary of pure convention and no instinctive way to call for help.
for (const preset of Object.values(VOCABULARIES)) {
  check(`the "${preset.name}" setting still lets someone signal for help`,
    preset.gestures.includes('open_palm'));
}

check('every preset names only gestures that actually exist',
  Object.values(VOCABULARIES).every((v) => v.gestures.every((g) => g in CARE_MODE.bindings)));

check('the largest preset is the whole vocabulary',
  VOCABULARIES.full.gestures.length === Object.keys(CARE_MODE.bindings).length);

check('the presets get progressively larger',
  VOCABULARIES.simple.gestures.length < VOCABULARIES.basic.gestures.length
    && VOCABULARIES.basic.gestures.length < VOCABULARIES.full.gestures.length);

// A patient on the simple setting who happens to make a thumbs-up must not
// page the ward: an accidental shape is exactly what the setting exists to
// stop being meaningful.
check('a gesture outside the setting cannot fire',
  !gestureEnabled('care', 'simple', 'thumb_up'));
check('a gesture inside the setting can',
  gestureEnabled('care', 'simple', 'open_palm'));

// Device mode is a different user with a different problem — someone with wet
// or sterile hands using this daily, for whom memorised shortcuts are fine.
check('device control is not restricted by a patient setting',
  gestureEnabled('device', 'simple', 'thumb_up'));

// Showing a patient a shape that would do nothing is worse than showing them
// nothing, so the legend has to agree with what can actually fire.
check('the legend shows only what is switched on',
  orderedBindings('care', 'simple').length === 1);
check('the legend shows everything when everything is on',
  orderedBindings('care', 'full').length === Object.keys(CARE_MODE.bindings).length);
check('an unknown setting falls back to the safe default rather than to none',
  orderedBindings('care', 'nonsense-preset').length === 1);

/* ============================ what it says aloud ======================== */

console.log('\n  Voice');

const { PHRASES, SPOKEN_PHASES } = await import('../public/js/core/phrases.js');
const bedsideSource = fsSync.readFileSync(new URL('../public/js/pages/patient.js', import.meta.url), 'utf8');

check('there is a phrase for every phase that speaks',
  SPOKEN_PHASES.every((k) => typeof PHRASES[k] === 'string' && PHRASES[k].trim().length > 0));

// The two moments a patient must be told about without having to look at a
// screen. If either stopped being spoken, someone lying with their eyes shut
// would have no way of knowing help was coming.
check('the patient is told out loud that help is coming', 'sent' in PHRASES);
check('and told out loud when someone is on the way', 'acked' in PHRASES);

// A display is not a narrator. Speaking every flicker of recognition would be
// unbearable to lie next to for a whole shift, so only outcomes are spoken.
check('recognition progress is never spoken aloud',
  !('holding' in PHRASES) && !('seen' in PHRASES) && !('idle' in PHRASES));

check('every spoken phrase is a short, complete sentence',
  Object.values(PHRASES).every((p) => p.length < 60 && /[.!?]$/.test(p)));

// Staff names are shown, never synthesised: a mispronounced name announced to
// a frightened patient is worse than no name at all.
check('no phrase tries to interpolate a name',
  !Object.values(PHRASES).some((p) => p.includes('${') || p.includes('{{')));

// The audio is optional — but if it has been rendered, it must cover every
// phrase, or a patient gets a good voice for one line and a robot for the next.
const audioDir = new URL('../public/audio/', import.meta.url);
const clips = fsSync.existsSync(audioDir)
  ? fsSync.readdirSync(audioDir).filter((f) => /\.(mp3|wav)$/.test(f))
  : [];
if (clips.length === 0) {
  console.log('  \x1b[2m  (no rendered audio yet — the browser voice covers it)\x1b[0m');
} else {
  check('rendered audio covers every phrase',
    SPOKEN_PHASES.every((k) => clips.some((f) => f.startsWith(`${k}.`))),
    `have ${clips.join(', ')}`);
}

// The bedside screen is opened once and then left for weeks, so it has almost
// no user gestures to spend on audio permission. Failing silently would leave
// staff believing the room can speak to the patient when it cannot.
check('a bedside screen that cannot make a sound says so',
  bedsideSource.includes('showSoundHint'));

// The two moments must actually be wired to the two phrases, not merely exist.
check('the patient hears that the alert went', bedsideSource.includes("voice.say('sent')"));
check('and hears that someone is coming', bedsideSource.includes("voice.say('acked')"));

console.log('');
if (failures) {
  console.log(`  \x1b[31m${failures} check(s) failed.\x1b[0m\n`);
  process.exit(1);
}
console.log('  \x1b[32mAll checks passed.\x1b[0m\n');
