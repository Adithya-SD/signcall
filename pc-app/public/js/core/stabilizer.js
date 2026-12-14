/**
 * Turns a noisy per-frame classification into a decision.
 *
 * A single frame never triggers anything. A gesture must be held, still, and
 * unambiguous for its full hold time, and the progress bar the patient sees
 * is literally this state — so an accidental pose can be seen filling up and
 * aborted just by moving the hand.
 *
 * Progress decays rather than resetting on a dropped frame. Recognition
 * flickers constantly in real rooms (a hand crossing a bright window, motion
 * blur, a wrist rotating past the model's comfort zone); a hard reset would
 * make the system feel broken, while a decay just costs the patient a moment.
 */

const DECAY_ABSENT = 2.5;    // hand gone: bleed progress away quickly
const DECAY_SWITCH = 2.0;    // a different gesture is winning now
const DECAY_UNSURE = 1.2;    // same gesture, but the score slipped
const DECAY_UNSTEADY = 0.35; // right gesture, hand is moving too much
const GLOBAL_LOCKOUT_MS = 900; // nothing else may fire straight after a trigger
// Speed credited to a pose that is being sustained rather than won outright:
// enough to keep filling steadily, not enough to feel instant.
const SUSTAIN_SPEED_SCORE = 0.62;
// How long the hand may vanish from the model's output before that counts as
// the hand actually going away. Tracking drops a frame or two routinely — a
// wrist rotates, a hand crosses a bright window — and a hand cannot teleport,
// so a gap this short is a hiccup in the tracker, not a change of intent.
const LOST_GRACE_MS = 350;

export class Stabilizer {
  /**
   * @param {object} opts
   * @param {(id:string)=>object} opts.bindingFor  gesture id -> { holdMs, cooldownMs, repeatMs }
   * @param {number} [opts.defaultHoldMs]
   * @param {number} [opts.defaultCooldownMs]
   * @param {number} [opts.motionLimit]  hand widths per second before "hold still"
   */
  constructor(opts) {
    this.bindingFor = opts.bindingFor;
    this.defaultHoldMs = opts.defaultHoldMs ?? 1400;
    this.defaultCooldownMs = opts.defaultCooldownMs ?? 6000;
    this.motionLimit = opts.motionLimit ?? 1.6;
    this.reset();
  }

  reset() {
    this.candidate = null;
    this.elapsed = 0;
    this.state = 'idle';
    this.reason = 'Waiting for a hand';
    this.lastFiredAt = new Map();
    this.lockedGesture = null;   // must be released before it can fire again
    this.globalLockUntil = 0;
    this.repeatAt = 0;
    this.lastSeenAt = 0;
  }

  holdMs(id) {
    return this.bindingFor(id)?.holdMs ?? this.defaultHoldMs;
  }

  cooldownMs(id) {
    return this.bindingFor(id)?.cooldownMs ?? this.defaultCooldownMs;
  }

  progress() {
    if (!this.candidate) return 0;
    return Math.min(1, this.elapsed / this.holdMs(this.candidate));
  }

  cooldownRemaining(id, now) {
    const last = this.lastFiredAt.get(id);
    if (!last) return 0;
    return Math.max(0, this.cooldownMs(id) - (now - last));
  }

  decay(dt, rate) {
    this.elapsed -= dt * rate;
    if (this.elapsed <= 0) {
      this.elapsed = 0;
      this.candidate = null;
      this.lockedGesture = null;
    }
  }

  /**
   * @param {object} sample
   * @param {number} sample.dt        ms since the previous update
   * @param {boolean} sample.present  a hand is in frame
   * @param {boolean} sample.confident classifier is sure enough to name a pose
   * @param {boolean} [sample.holding] the current candidate is still plausible,
   *        judged on the looser sustain thresholds
   * @param {{id:string,score:number}|null} sample.top
   * @param {number} sample.motion    hand widths per second
   * @param {number} sample.now
   * @returns {{fired:string|null, repeat:boolean, state:string, reason:string,
   *            candidate:string|null, progress:number}}
   */
  update({ dt, present, confident, holding, top, motion, now }) {
    const step = Math.min(dt, 250); // a stalled tab must not bank hold time
    let fired = null;
    let repeat = false;

    if (!present || !top) {
      // Inside the grace window, hold what has been built rather than bleeding
      // it away: the hand is almost certainly still there and still in the
      // same shape, and punishing a dropped frame makes a gesture that is
      // being held perfectly well never complete.
      //
      // A gesture that has already fired is excluded. There the decay is not
      // protecting progress, it is what clears the release-lock — so keeping
      // it alive through the grace window would mean a hand that never quite
      // disappears could not re-arm at all.
      const spent = this.lockedGesture && this.lockedGesture === this.candidate;
      if (this.candidate && !spent && now - this.lastSeenAt < LOST_GRACE_MS) {
        this.state = 'holding';
        this.reason = 'Keep holding…';
        return this.snapshot(fired, repeat);
      }
      this.decay(step, DECAY_ABSENT);
      this.state = 'idle';
      this.reason = present ? 'Hold a clear hand shape' : 'No hand in view';
      return this.snapshot(fired, repeat);
    }
    this.lastSeenAt = now;

    // A pose already being held only has to stay plausible. Without this the
    // score crossing back over the acquisition threshold — which it does
    // constantly on a real hand — decays progress faster than holding rebuilds
    // it, and the gesture never completes no matter how long it is held.
    const sustaining = !!holding && !!this.candidate;

    if (!confident && !sustaining) {
      this.decay(step, DECAY_UNSURE);
      this.state = 'searching';
      this.reason = 'Hand seen — shape unclear';
      return this.snapshot(fired, repeat);
    }

    if (this.candidate && this.candidate !== top.id && !sustaining) {
      // Do not jump straight to the new pose: bleed the old one out first so
      // a hand passing through an intermediate shape cannot bank progress.
      this.decay(step, DECAY_SWITCH);
      this.state = 'searching';
      this.reason = 'Settling on a shape';
      if (this.candidate) return this.snapshot(fired, repeat);
    }

    if (!this.candidate) {
      this.candidate = top.id;
      this.elapsed = 0;
    }

    const binding = this.bindingFor(this.candidate);
    if (!binding) {
      this.state = 'unbound';
      this.reason = 'Gesture not assigned in this mode';
      return this.snapshot(fired, repeat);
    }

    // Held controls (volume, brightness) re-fire on a timer for as long as the
    // pose is held, so they skip the cooldown and lockout that one-shot
    // gestures use. Movement tolerance loosens too: nobody holds a thumb
    // perfectly still through six volume steps.
    if (this.state === 'repeating' && binding.repeatMs && this.candidate === top.id) {
      if (motion > this.motionLimit * 2) {
        this.decay(step, DECAY_UNSTEADY);
        this.state = 'unsteady';
        this.reason = 'Hold your hand still';
        return this.snapshot(fired, repeat);
      }
      if (now >= this.repeatAt) {
        fired = this.candidate;
        repeat = true;
        this.repeatAt = now + binding.repeatMs;
      }
      this.reason = 'Holding — repeating';
      return this.snapshot(fired, repeat);
    }

    const cooling = this.cooldownRemaining(this.candidate, now);
    if (cooling > 0) {
      this.elapsed = 0;
      this.state = 'cooldown';
      this.reason = `Just sent — ready in ${Math.ceil(cooling / 1000)}s`;
      return this.snapshot(fired, repeat);
    }

    if (this.lockedGesture === this.candidate) {
      // Fired already; the hand has to leave this shape before it counts again.
      this.state = 'spent';
      this.reason = 'Lower your hand to send again';
      return this.snapshot(fired, repeat);
    }

    if (motion > this.motionLimit) {
      this.decay(step, DECAY_UNSTEADY);
      this.state = 'unsteady';
      this.reason = 'Hold your hand still';
      return this.snapshot(fired, repeat);
    }

    if (now < this.globalLockUntil) {
      this.state = 'locked';
      this.reason = 'One moment…';
      return this.snapshot(fired, repeat);
    }

    // Confidence above the bar earns full speed; a marginal score earns less,
    // so a barely-recognised pose takes visibly longer to commit.
    const heldScore = sustaining && this.candidate !== top.id ? SUSTAIN_SPEED_SCORE : top.score;
    const quality = 0.6 + 0.4 * Math.min(1, (heldScore - 0.6) / 0.35);
    this.elapsed += step * Math.max(0.4, quality);

    if (this.elapsed >= this.holdMs(this.candidate)) {
      fired = this.candidate;
      if (binding.repeatMs) {
        this.elapsed = this.holdMs(this.candidate);
        this.repeatAt = now + binding.repeatMs;
        this.state = 'repeating';
        this.reason = 'Holding — repeating';
      } else {
        this.lastFiredAt.set(fired, now);
        this.globalLockUntil = now + GLOBAL_LOCKOUT_MS;
        this.lockedGesture = fired;
        this.state = 'fired';
        this.reason = 'Sent';
      }
      return this.snapshot(fired, repeat);
    }

    this.state = 'holding';
    this.reason = 'Hold…';
    return this.snapshot(fired, repeat);
  }

  snapshot(fired = null, repeat = false) {
    return {
      fired,
      repeat,
      state: this.state,
      reason: this.reason,
      candidate: this.candidate,
      progress: this.progress(),
    };
  }
}

/**
 * Hand travel between frames, expressed in hand widths per second so it does
 * not change meaning when the patient is closer to or further from the lens.
 */
export class MotionTracker {
  constructor() { this.last = null; this.smoothed = undefined; }

  update(centre, scale, now) {
    if (!centre) { this.last = null; this.smoothed = undefined; return 0; }
    if (!this.last) { this.last = { ...centre, t: now }; this.smoothed = undefined; return 0; }
    const dt = Math.max(1, now - this.last.t);
    const travelled = Math.hypot(centre.x - this.last.x, centre.y - this.last.y) / Math.max(scale, 1e-3);
    this.last = { ...centre, t: now };
    const speed = (travelled / dt) * 1000;
    // Light smoothing: a single jittery landmark frame should not read as a
    // wave, and a real wave stays above the limit for many frames anyway.
    this.smoothed = this.smoothed === undefined ? speed : this.smoothed * 0.6 + speed * 0.4;
    return this.smoothed;
  }
}
