/**
 * Small vector helpers shared by the gesture classifier.
 *
 * MediaPipe returns landmarks normalised to [0,1] against the image box, so a
 * 16:9 frame squashes every horizontal distance. Everything here works on
 * pixel-space points produced by toPixels(), where distances are true again.
 */

export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** 0 below `lo`, 1 above `hi`, linear in between. Soft thresholds beat hard ones. */
export function ramp(value, lo, hi) {
  if (hi === lo) return value >= hi ? 1 : 0;
  return clamp01((value - lo) / (hi - lo));
}

/** Raises a 0..1 score so it can only ever pull a product down to `floor`. */
export const soften = (score, floor) => floor + (1 - floor) * clamp01(score);

/**
 * Landmark z is scaled roughly like x, so multiplying it by the frame width
 * keeps all three axes comparable.
 */
export function toPixels(landmarks, width, height) {
  const out = new Array(landmarks.length);
  for (let i = 0; i < landmarks.length; i++) {
    const p = landmarks[i];
    out[i] = { x: p.x * width, y: p.y * height, z: (p.z || 0) * width };
  }
  return out;
}

export function dist(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = (a.z || 0) - (b.z || 0);
  return Math.hypot(dx, dy, dz);
}

export function dist2d(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Interior angle at `b`, in degrees. 180 = perfectly straight joint. */
export function angleAt(a, b, c) {
  const v1x = a.x - b.x, v1y = a.y - b.y, v1z = (a.z || 0) - (b.z || 0);
  const v2x = c.x - b.x, v2y = c.y - b.y, v2z = (c.z || 0) - (b.z || 0);
  const n1 = Math.hypot(v1x, v1y, v1z);
  const n2 = Math.hypot(v2x, v2y, v2z);
  if (n1 < 1e-6 || n2 < 1e-6) return 180;
  const cos = (v1x * v2x + v1y * v2y + v1z * v2z) / (n1 * n2);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

export function centroid(points) {
  let x = 0, y = 0;
  for (const p of points) { x += p.x; y += p.y; }
  return { x: x / points.length, y: y / points.length };
}
