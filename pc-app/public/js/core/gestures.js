import { toPixels, dist, dist2d, angleAt, ramp, soften, clamp01, centroid } from './geom.js';

/**
 * Rule-based hand-pose classifier over MediaPipe hand landmarks.
 *
 * Why rules and not a trained classifier: every measurement below is divided
 * by the hand's own size, so a child's hand two metres from a ceiling camera
 * scores the same as an adult's hand at arm's length. There is no training
 * set to drift, nothing to download beyond the landmark model, and when a
 * gesture misfires you can read the exact reason off the feature panel.
 *
 * Joint angles are measured in 3D (landmark z included) so a hand tilted
 * toward the lens still reads correctly. Up/down tests use image-space y
 * only, which keeps them correct whether or not the view is mirrored.
 */

// Landmark indices, per the MediaPipe hand topology.
const WRIST = 0;
const THUMB = { cmc: 1, mcp: 2, ip: 3, tip: 4 };
const FINGERS = {
  index: { mcp: 5, pip: 6, dip: 7, tip: 8 },
  middle: { mcp: 9, pip: 10, dip: 11, tip: 12 },
  ring: { mcp: 13, pip: 14, dip: 15, tip: 16 },
  pinky: { mcp: 17, pip: 18, dip: 19, tip: 20 },
};
const FINGER_NAMES = ['index', 'middle', 'ring', 'pinky'];

export const GESTURE_IDS = [
  'open_palm',
  'fist',
  'victory',
  'thumb_up',
  'thumb_down',
  'point_up',
  'ok_sign',
  'pinch',
];

/**
 * A gesture must clear SCORE_FLOOR, and beat the runner-up by SCORE_MARGIN,
 * before it is picked up at all.
 *
 * Holding on to one is deliberately easier than acquiring it. Scores wobble
 * constantly while a real pose is held — a knuckle rotates a few degrees, the
 * light shifts — and a single threshold makes that wobble fatal: the pose
 * crosses back and forth over the bar, progress builds and decays, and the
 * ring visibly stutters without ever completing. Requiring more to start than
 * to continue is what turns that into a smooth fill.
 */
export const SCORE_FLOOR = 0.62;
export const SCORE_MARGIN = 0.10;
export const SUSTAIN_FLOOR = 0.45;
export const SUSTAIN_MARGIN = 0.02;

function fingerState(px, joint) {
  const atPip = angleAt(px[joint.mcp], px[joint.pip], px[joint.dip]);
  const atDip = angleAt(px[joint.pip], px[joint.dip], px[joint.tip]);
  return {
    atPip,
    atDip,
    // Straight only when both joints agree; one straight knuckle is not a
    // raised finger.
    extended: ramp(atPip, 120, 165) * ramp(atDip, 110, 160),
    // Fully folded by the time the middle knuckle passes 85 degrees.
    folded: ramp(160 - atPip, 25, 75),
  };
}

function thumbState(px, scale) {
  const atMcp = angleAt(px[THUMB.cmc], px[THUMB.mcp], px[THUMB.ip]);
  const atIp = angleAt(px[THUMB.mcp], px[THUMB.ip], px[THUMB.tip]);
  const straight = ramp(atMcp, 125, 162) * ramp(atIp, 130, 168);
  // How far the thumb tip sits from the base of the index finger, in hand
  // widths: tucked into a fist is short, held out is long.
  const spread = dist(px[THUMB.tip], px[FINGERS.index.mcp]) / scale;
  return { atMcp, atIp, straight, spread, out: ramp(spread, 0.62, 1.05) };
}

export function extractFeatures(landmarks, width, height) {
  const px = toPixels(landmarks, width, height);

  // Hand scale: wrist to the base of the middle finger. Rigid, visible in
  // every pose, and immune to how far away the camera is.
  const scale = Math.max(dist(px[WRIST], px[FINGERS.middle.mcp]), 1e-3);

  const fingers = {};
  for (const name of FINGER_NAMES) fingers[name] = fingerState(px, FINGERS[name]);
  const thumb = thumbState(px, scale);

  const extAll = Math.min(...FINGER_NAMES.map((n) => fingers[n].extended));
  const foldAll = Math.min(...FINGER_NAMES.map((n) => fingers[n].folded));
  const foldBut = (...skip) => Math.min(...FINGER_NAMES.filter((n) => !skip.includes(n)).map((n) => fingers[n].folded));
  const extBut = (...skip) => Math.min(...FINGER_NAMES.filter((n) => !skip.includes(n)).map((n) => fingers[n].extended));

  // Which way a bone points on screen, as the vertical part of a unit vector:
  // +1 straight up the image, -1 straight down. Independent of hand size and
  // of distance from the lens, unlike a raw offset, and unchanged by
  // mirroring, so a left hand and a flipped webcam both read correctly.
  const dirUp = (from, to) => {
    const dx = px[to].x - px[from].x;
    const dy = px[to].y - px[from].y;
    const len = Math.hypot(dx, dy);
    return len < 1e-6 ? 0 : -dy / len;
  };

  return {
    px,
    scale,
    fingers,
    thumb,
    extAll,
    foldAll,
    foldBut,
    extBut,
    // Approval and refusal are the same hand, so only the thumb's heading
    // separates them. A sideways thumb scores as neither, which is correct:
    // it is not an answer.
    thumbUp: ramp(dirUp(THUMB.mcp, THUMB.tip), 0.5, 0.85),
    thumbDown: ramp(-dirUp(THUMB.mcp, THUMB.tip), 0.5, 0.85),
    indexUp: ramp(dirUp(FINGERS.index.mcp, FINGERS.index.tip), 0.55, 0.88),
    // Fingertip spans, in hand widths.
    vSpread: dist2d(px[FINGERS.index.tip], px[FINGERS.middle.tip]) / scale,
    palmSpread: dist2d(px[FINGERS.index.tip], px[FINGERS.pinky.tip]) / scale,
    pinchGap: dist(px[THUMB.tip], px[FINGERS.index.tip]) / scale,
    centre: centroid([px[WRIST], px[FINGERS.middle.mcp], px[FINGERS.index.mcp], px[FINGERS.pinky.mcp]]),
  };
}

export function scoreGestures(f) {
  // A pinch means the tips are all but touching. Anything looser also
  // describes a thumb resting against a curled index finger, which is just a
  // fist or a thumbs-up.
  const pinchClosed = ramp(0.42 - f.pinchGap, 0.04, 0.22);
  // You cannot touch your thumb to your index tip with the index curled into
  // your palm — a real pinch arches that finger. Without this, a fist with the
  // thumb resting near the curled index scores as a pinch, and a thumbs-up
  // (fingers folded, thumb alongside them) is exactly that shape.
  const indexArched = ramp(f.fingers.index.atPip, 80, 118);
  const othersExtended = f.extBut('index');
  const othersFolded = f.foldBut('index');

  const scores = {
    // Four extended fingers is the signature; nothing else in the vocabulary
    // has it. The thumb and the fan of the fingers only nudge the score,
    // because this is the emergency gesture and it has to survive a palm held
    // at an angle, or with the thumb tucked alongside.
    open_palm:
      f.extAll *
      soften(f.thumb.out, 0.75) *
      soften(ramp(f.palmSpread, 0.8, 1.4), 0.7),

    // A tucked or bent thumb is what separates a fist from a thumbs-up.
    fist: f.foldAll * (1 - Math.max(f.thumbUp, f.thumbDown) * f.thumb.straight),

    victory:
      f.fingers.index.extended *
      f.fingers.middle.extended *
      f.fingers.ring.folded *
      f.fingers.pinky.folded *
      ramp(f.vSpread, 0.30, 0.65),

    thumb_up: f.foldAll * f.thumb.straight * f.thumbUp,
    thumb_down: f.foldAll * f.thumb.straight * f.thumbDown,

    point_up:
      f.fingers.index.extended *
      f.foldBut('index') *
      f.indexUp *
      // Rules out a victory sign whose middle finger the model half-lost.
      (1 - f.fingers.middle.extended * 0.9),

    ok_sign: pinchClosed * indexArched * othersExtended,
    pinch: pinchClosed * indexArched * soften(othersFolded, 0.3) * (1 - othersExtended),
  };

  for (const id of GESTURE_IDS) scores[id] = clamp01(scores[id] || 0);
  return scores;
}

/**
 * @returns {{scores:object, top:{id:string,score:number}|null, runnerUp:object,
 *            margin:number, confident:boolean, features:object}}
 */
export function classify(landmarks, width, height) {
  const features = extractFeatures(landmarks, width, height);
  const scores = scoreGestures(features);

  const ranked = GESTURE_IDS
    .map((id) => ({ id, score: scores[id] }))
    .sort((a, b) => b.score - a.score);

  const top = ranked[0];
  const runnerUp = ranked[1];
  const margin = top.score - runnerUp.score;

  return {
    scores,
    top: top.score > 0 ? top : null,
    runnerUp,
    margin,
    // Two similar-looking poses that both score highly mean the hand is
    // between shapes. Refusing to pick is the correct answer there.
    confident: top.score >= SCORE_FLOOR && margin >= SCORE_MARGIN,
    features,
  };
}

/**
 * Is `id` still being held? Used once a gesture has been picked up, where the
 * bar is lower — it only has to remain plausible and roughly the best guess,
 * not win outright on every single frame.
 */
export function stillHolding(result, id) {
  if (!result || !id) return false;
  const score = result.scores[id] ?? 0;
  if (score < SUSTAIN_FLOOR) return false;
  return (result.top?.score ?? 0) - score <= Math.max(SUSTAIN_MARGIN, 0.15);
}
