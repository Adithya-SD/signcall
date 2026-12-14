/**
 * One Euro filter — landmark smoothing that does not add lag.
 *
 * Hand landmarks jitter by a pixel or two every frame even when a hand is
 * perfectly still. That jitter is what makes a finger flicker between
 * "extended" and "folded" at the threshold, and it is the single largest
 * source of misreads in practice.
 *
 * A plain low-pass filter would fix the jitter and ruin everything else: it
 * lags behind real movement, so a hand that changes shape takes noticeably
 * longer to be recognised. The One Euro filter varies its own cutoff with
 * measured speed — heavy smoothing while the hand is still, almost none while
 * it moves — which removes the jitter without the lag.
 *
 * Géry Casiez, Nicolas Roussel, Daniel Vogel (CHI 2012).
 */

class LowPass {
  constructor() {
    this.value = null;
  }

  filter(x, alpha) {
    this.value = this.value === null ? x : alpha * x + (1 - alpha) * this.value;
    return this.value;
  }

  reset() {
    this.value = null;
  }
}

class OneEuroScalar {
  /**
   * @param {object} opts
   * @param {number} opts.minCutoff Hz. Lower = steadier when still, but laggier.
   * @param {number} opts.beta      speed coefficient. Higher = quicker to follow fast motion.
   * @param {number} opts.dCutoff   Hz, cutoff for the speed estimate itself.
   */
  constructor({ minCutoff = 1.2, beta = 0.05, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = new LowPass();
    this.dx = new LowPass();
    this.lastValue = null;
    this.lastTime = null;
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(value, now) {
    if (this.lastTime === null) {
      this.lastTime = now;
      this.lastValue = value;
      this.x.filter(value, 1);
      return value;
    }

    // Clamp dt: a stalled tab or a dropped stream must not be read as an
    // enormous time step, which would blow the filter wide open.
    const dt = Math.min(0.25, Math.max(1 / 240, (now - this.lastTime) / 1000));
    this.lastTime = now;

    const rawSpeed = (value - (this.lastValue ?? value)) / dt;
    this.lastValue = value;
    const speed = this.dx.filter(rawSpeed, OneEuroScalar.alpha(this.dCutoff, dt));

    // The heart of it: cutoff rises with speed, so smoothing gets out of the
    // way exactly when the hand is actually moving.
    const cutoff = this.minCutoff + this.beta * Math.abs(speed);
    return this.x.filter(value, OneEuroScalar.alpha(cutoff, dt));
  }

  reset() {
    this.x.reset();
    this.dx.reset();
    this.lastValue = null;
    this.lastTime = null;
  }
}

/** One filter per axis of every landmark in a hand. */
export class LandmarkFilter {
  constructor(options = {}) {
    this.options = options;
    this.axes = new Map();
    this.lastUsedAt = 0;
  }

  key(index, axis) {
    return index * 3 + axis;
  }

  /**
   * @param {Array<{x:number,y:number,z:number}>} landmarks normalised, 0..1
   * @param {number} now performance.now()
   */
  apply(landmarks, now) {
    // A hand that left and came back is a new hand: carrying the old state
    // across would drag the first frames toward wherever it used to be.
    if (this.lastUsedAt && now - this.lastUsedAt > 400) this.reset();
    this.lastUsedAt = now;

    const out = new Array(landmarks.length);
    for (let i = 0; i < landmarks.length; i++) {
      const p = landmarks[i];
      out[i] = {
        x: this.axis(i, 0).filter(p.x, now),
        y: this.axis(i, 1).filter(p.y, now),
        z: this.axis(i, 2).filter(p.z || 0, now),
      };
    }
    return out;
  }

  axis(index, axis) {
    const key = this.key(index, axis);
    let filter = this.axes.get(key);
    if (!filter) {
      filter = new OneEuroScalar(this.options);
      this.axes.set(key, filter);
    }
    return filter;
  }

  reset() {
    for (const filter of this.axes.values()) filter.reset();
  }
}

export { OneEuroScalar };
