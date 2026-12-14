/**
 * Canvas rendering for the monitor view.
 *
 * Rotation, mirroring and gain are already applied upstream, in FramePrep, so
 * by the time a frame arrives here it is the right way up and the landmarks
 * are in the same space as the pixels. That leaves exactly one transform in
 * this file — fitting the picture into the box — and one place for an
 * alignment bug to hide instead of four.
 */

const BONES = [
  [0, 1], [1, 2], [2, 3], [3, 4],            // thumb
  [0, 5], [5, 6], [6, 7], [7, 8],            // index
  [5, 9], [9, 10], [10, 11], [11, 12],       // middle
  [9, 13], [13, 14], [14, 15], [15, 16],     // ring
  [13, 17], [17, 18], [18, 19], [19, 20],    // pinky
  [0, 17],                                   // palm edge
];
const TIPS = new Set([4, 8, 12, 16, 20]);

/** Letterbox fit: never stretch a camera picture to fill a differently-shaped box. */
export function fitRect(imageW, imageH, boxW, boxH) {
  const scale = Math.min(boxW / imageW, boxH / imageH);
  const w = imageW * scale;
  const h = imageH * scale;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h, scale };
}

/** Sizes the backing store to the CSS box at device resolution. */
export function resizeCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return { width: canvas.width, height: canvas.height, dpr };
}

export function drawFrame(ctx, image, imageW, imageH) {
  const { width, height } = ctx.canvas;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  const rect = fitRect(imageW, imageH, width, height);
  ctx.drawImage(image, rect.x, rect.y, rect.w, rect.h);
  return rect;
}

/** Normalised landmark → canvas pixels. */
export function project(landmark, rect) {
  return { x: rect.x + landmark.x * rect.w, y: rect.y + landmark.y * rect.h };
}

export function drawHand(ctx, landmarks, rect, { colour = '#30d158', dpr = 1, alpha = 1 } = {}) {
  const points = landmarks.map((lm) => project(lm, rect));

  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Dark underlay first: the skeleton has to stay readable over a white
  // bedsheet as well as over a dark room.
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.lineWidth = 7 * dpr;
  for (const [a, b] of BONES) {
    ctx.beginPath();
    ctx.moveTo(points[a].x, points[a].y);
    ctx.lineTo(points[b].x, points[b].y);
    ctx.stroke();
  }

  ctx.strokeStyle = colour;
  ctx.lineWidth = 3 * dpr;
  for (const [a, b] of BONES) {
    ctx.beginPath();
    ctx.moveTo(points[a].x, points[a].y);
    ctx.lineTo(points[b].x, points[b].y);
    ctx.stroke();
  }

  ctx.fillStyle = colour;
  for (let i = 0; i < points.length; i++) {
    ctx.beginPath();
    ctx.arc(points[i].x, points[i].y, (TIPS.has(i) ? 5 : 3) * dpr, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  return points;
}

/**
 * The hold-to-confirm ring, drawn over the hand.
 *
 * This is the entire safety story made visible: an accidental gesture can be
 * watched filling up and aborted just by moving, which is far more reassuring
 * than any amount of tuning nobody can see.
 */
export function drawHoldRing(ctx, centre, radius, progress, { colour = '#30d158', dpr = 1, label = '', image = null } = {}) {
  const start = -Math.PI / 2;

  ctx.save();
  ctx.lineCap = 'round';

  ctx.beginPath();
  ctx.arc(centre.x, centre.y, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)';
  ctx.lineWidth = 9 * dpr;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(centre.x, centre.y, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
  ctx.lineWidth = 6 * dpr;
  ctx.stroke();

  if (progress > 0.001) {
    ctx.beginPath();
    ctx.arc(centre.x, centre.y, radius, start, start + Math.PI * 2 * Math.min(1, progress));
    ctx.strokeStyle = colour;
    ctx.lineWidth = 6 * dpr;
    ctx.shadowColor = colour;
    ctx.shadowBlur = 12 * dpr;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  // The hand drawing inside the ring: the shape currently being held, sitting
  // on the hand that is holding it. The artwork is already white, which is
  // what it needs to be over a camera picture, so it is drawn as-is with a
  // shadow to keep it off a pale background.
  if (image?.complete && image.naturalWidth) {
    const size = radius * 1.05;
    ctx.shadowColor = 'rgba(0, 0, 0, 0.5)';
    ctx.shadowBlur = 8 * dpr;
    ctx.drawImage(image, centre.x - size / 2, centre.y - size / 2, size, size);
    ctx.shadowBlur = 0;
  } else if (label) {
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `${Math.round(radius * 0.85)}px system-ui, sans-serif`;
    ctx.fillText(label, centre.x, centre.y + radius * 0.04);
  }
  ctx.restore();
}

/** A floating caption over the picture, used for "hold still" and the like. */
export function drawBanner(ctx, text, { dpr = 1, tone = 'neutral' } = {}) {
  if (!text) return;
  const { width, height } = ctx.canvas;
  const tones = {
    neutral: ['rgba(20,20,22,0.72)', 'rgba(255,255,255,0.92)'],
    warn: ['rgba(255,149,0,0.92)', '#1a1200'],
  };
  const [bg, fg] = tones[tone] || tones.neutral;

  ctx.save();
  ctx.font = `600 ${Math.round(15 * dpr)}px system-ui, sans-serif`;
  const metrics = ctx.measureText(text);
  const padX = 16 * dpr;
  const boxW = metrics.width + padX * 2;
  const boxH = 38 * dpr;
  const x = (width - boxW) / 2;
  const y = height - boxH - 18 * dpr;

  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, boxH / 2);
  ctx.fill();

  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, width / 2, y + boxH / 2);
  ctx.restore();
}
