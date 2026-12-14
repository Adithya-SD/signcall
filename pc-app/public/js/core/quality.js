/**
 * Why recognition is not working, in words a patient or a nurse can act on.
 *
 * A gesture system that silently fails is worse than one that says "you are
 * too far from the camera". Most real-world failures are not model failures —
 * they are a dark room, a hand too small in frame, a camera pointed at the
 * ceiling, or a hand half out of shot. All of those are measurable, and all
 * of them have an obvious fix if you tell someone what they are.
 */

const SAMPLE = 24; // downsample the frame to 24x24 before measuring light

let scratch = null;
function scratchContext() {
  if (!scratch) {
    scratch = document.createElement('canvas');
    scratch.width = SAMPLE;
    scratch.height = SAMPLE;
  }
  return scratch.getContext('2d', { willReadFrequently: true });
}

/**
 * Average luminance and spread, 0..1. Sampling a tiny downscaled copy costs
 * almost nothing and is plenty to tell a dark room from a lit one.
 */
export function measureLight(image, width, height) {
  try {
    const ctx = scratchContext();
    ctx.drawImage(image, 0, 0, width, height, 0, 0, SAMPLE, SAMPLE);
    const { data } = ctx.getImageData(0, 0, SAMPLE, SAMPLE);

    let sum = 0;
    let sumSq = 0;
    const n = SAMPLE * SAMPLE;
    for (let i = 0; i < data.length; i += 4) {
      // Rec. 601 luma: close enough, and cheap.
      const y = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255;
      sum += y;
      sumSq += y * y;
    }
    const mean = sum / n;
    const variance = Math.max(0, sumSq / n - mean * mean);
    return { brightness: mean, contrast: Math.sqrt(variance) };
  } catch {
    // A tainted or zero-sized frame: assume it is fine rather than nagging.
    return { brightness: 0.5, contrast: 0.2 };
  }
}

/**
 * How well the hand is presented to the camera.
 * @param {object} features from extractFeatures()
 * @param {number} width  frame width in pixels
 * @param {number} height frame height in pixels
 */
export function measureHand(features, width, height) {
  // Hand size as a fraction of the smaller frame dimension. Below roughly 8%
  // the landmark model is working with too few pixels to place knuckles
  // reliably, and finger angles start to wobble by tens of degrees.
  const sizeRatio = features.scale / Math.min(width, height);

  let inside = 0;
  for (const p of features.px) {
    if (p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height) inside += 1;
  }
  const framing = inside / features.px.length;

  return { sizeRatio, framing };
}

const REASONS = {
  dark: {
    id: 'dark',
    title: 'The room is too dark',
    detail: 'Turn on a light, or point the camera away from a bright window.',
  },
  washed: {
    id: 'washed',
    title: 'The picture is washed out',
    detail: 'Strong backlight behind the hand. Move the camera or close the blind.',
  },
  far: {
    id: 'far',
    title: 'Your hand is too far away',
    detail: 'Hold it closer to the camera, or use the camera’s zoom.',
  },
  close: {
    id: 'close',
    title: 'Your hand is too close',
    detail: 'Move it back so the whole hand and some space around it are visible.',
  },
  edge: {
    id: 'edge',
    title: 'Your hand is at the edge of the picture',
    detail: 'Move it toward the middle so the whole hand is visible.',
  },
  none: {
    id: 'none',
    title: 'No hand in view',
    detail: 'Hold one hand up, palm toward the camera.',
  },
  ok: { id: 'ok', title: null, detail: null },
};

/**
 * Combines both measurements into one verdict.
 * @returns {{ok:boolean, reason:object, sizeRatio:number, brightness:number}}
 */
export function assess({ light, hand, hasHand }) {
  const brightness = light?.brightness ?? 0.5;
  const contrast = light?.contrast ?? 0.2;

  // Lighting is judged first and regardless of whether a hand was found,
  // because a dark room is usually *why* no hand was found.
  if (brightness < 0.12 || (brightness < 0.2 && contrast < 0.06)) {
    return { ok: false, reason: REASONS.dark, brightness, sizeRatio: hand?.sizeRatio ?? 0 };
  }
  if (brightness > 0.93 && contrast < 0.07) {
    return { ok: false, reason: REASONS.washed, brightness, sizeRatio: hand?.sizeRatio ?? 0 };
  }
  if (!hasHand) {
    return { ok: false, reason: REASONS.none, brightness, sizeRatio: 0 };
  }
  if (hand.framing < 0.9) {
    return { ok: false, reason: REASONS.edge, brightness, sizeRatio: hand.sizeRatio };
  }
  if (hand.sizeRatio < 0.075) {
    return { ok: false, reason: REASONS.far, brightness, sizeRatio: hand.sizeRatio };
  }
  // Too close is as bad as too far, and much easier to do by accident. Once a
  // hand fills the frame the model has no context to place knuckles against,
  // fingers leave the picture, and the landmarks it returns are largely
  // guesswork — which shows up as a skeleton that will not sit on the hand.
  if (hand.sizeRatio > 0.42) {
    return { ok: false, reason: REASONS.close, brightness, sizeRatio: hand.sizeRatio };
  }
  return { ok: true, reason: REASONS.ok, brightness, sizeRatio: hand.sizeRatio };
}

/**
 * A CSS filter string that lifts a dim frame before the model sees it.
 * Applied to the detection input only — a nurse watching the feed should see
 * the room as it really is, not a brightened version of it.
 */
export function gainFor(brightness) {
  if (brightness >= 0.28) return null;
  // Aim for roughly 0.35 mean luminance, capped so noise is not amplified
  // into something the model reads as texture.
  const boost = Math.min(2.4, 0.35 / Math.max(brightness, 0.06));
  return `brightness(${boost.toFixed(2)}) contrast(1.15)`;
}
