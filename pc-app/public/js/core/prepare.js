/**
 * Gets a frame into the shape the recogniser needs before it sees it.
 *
 * Two corrections, both of which decide whether a real installation works:
 *
 *  - **Rotation.** Ceiling and corner-mounted cameras are frequently installed
 *    sideways or upside down. The landmark model copes with a rotated hand far
 *    less well than with an upright one, and "thumb up" is meaningless if the
 *    frame's idea of up is ninety degrees off. Rotating the pixels — rather
 *    than trying to rotate the landmarks afterwards — fixes the model's input
 *    and the gesture's meaning in one step, and keeps the overlay aligned for
 *    free.
 *
 *  - **Gain.** A ward at night is far darker than any webcam demo. Lifting a
 *    dim frame before detection recovers hands the model would otherwise miss.
 *    Only the copy fed to the model is brightened; the picture a nurse sees
 *    stays honest.
 *
 * When neither correction is needed the original frame is passed straight
 * through, so the common case costs nothing.
 */

export class FramePrep {
  constructor() {
    this.canvas = null;
    this.ctx = null;
  }

  ensure(width, height) {
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d', { alpha: false, willReadFrequently: false });
    }
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    return this.ctx;
  }

  /**
   * @param {{image:CanvasImageSource,width:number,height:number}} frame
   * @param {{rotate?:number, gain?:string|null, mirror?:boolean}} opts
   * @returns {{image:CanvasImageSource,width:number,height:number,transformed:boolean}}
   */
  process(frame, { rotate = 0, gain = null, mirror = false } = {}) {
    const turn = ((rotate % 360) + 360) % 360;
    if (!turn && !gain && !mirror) {
      return { image: frame.image, width: frame.width, height: frame.height, transformed: false };
    }

    const swap = turn === 90 || turn === 270;
    const outW = swap ? frame.height : frame.width;
    const outH = swap ? frame.width : frame.height;
    const ctx = this.ensure(outW, outH);

    ctx.save();
    ctx.filter = gain || 'none';
    ctx.translate(outW / 2, outH / 2);
    if (turn) ctx.rotate((turn * Math.PI) / 180);
    // Mirroring is baked in here too, so the landmarks the classifier receives
    // already match what the viewer sees. Every left/right question in the
    // pipeline then has exactly one answer.
    if (mirror) ctx.scale(-1, 1);
    ctx.drawImage(frame.image, -frame.width / 2, -frame.height / 2, frame.width, frame.height);
    ctx.restore();

    return { image: this.canvas, width: outW, height: outH, transformed: true };
  }
}

/**
 * Picks the hand to act on when the model reports more than one.
 *
 * Tracking two hands and choosing costs little and buys a lot: a patient may
 * have one arm cannulated or restrained, a visitor may be in frame, and the
 * model sometimes latches onto a face or a folded blanket for a frame or two.
 * The largest well-formed hand is the one nearest the camera, which is
 * reliably the one being deliberately shown.
 */
export function pickHand(landmarkSets, width, height) {
  if (!landmarkSets?.length) return null;
  if (landmarkSets.length === 1) return landmarkSets[0];

  let best = null;
  let bestScore = -1;
  for (const set of landmarkSets) {
    const wrist = set[0];
    const middle = set[9];
    const dx = (middle.x - wrist.x) * width;
    const dy = (middle.y - wrist.y) * height;
    const size = Math.hypot(dx, dy);

    // Prefer hands fully inside the frame; a hand half out of shot gives
    // unreliable landmarks even when it is the larger one.
    let inside = 0;
    for (const p of set) if (p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) inside += 1;
    const score = size * (inside / set.length);

    if (score > bestScore) { bestScore = score; best = set; }
  }
  return best;
}
