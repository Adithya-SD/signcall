/** Small shared helpers: DOM lookup, alert sounds and vibration. */

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/**
 * Alert sounds, synthesised rather than loaded, so there are no audio files to
 * ship and nothing to fail to download on a bad connection.
 *
 * Browsers block audio until the user has interacted with the page, which is
 * why pairing ends with a real button press: that tap is what unlocks sound
 * for the rest of the shift.
 */
export class Chime {
  constructor() {
    this.ctx = null;
    this.repeatTimer = null;
    this.enabled = true;
  }

  unlock() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      this.ctx = new Ctx();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx.state === 'running';
  }

  tone({ freq = 880, duration = 0.16, gain = 0.22, type = 'sine', at = 0 }) {
    if (!this.ctx || !this.enabled) return;
    const t0 = this.ctx.currentTime + at;
    const osc = this.ctx.createOscillator();
    const amp = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    // Ramped rather than gated: a hard start/stop clicks, and a clicking
    // alarm at 3am reads as a fault rather than a signal.
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(gain, t0 + 0.012);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(amp).connect(this.ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  /** Each level has its own recognisable shape, learnable without looking. */
  play(level) {
    if (!this.unlock()) return;
    switch (level) {
      case 'critical':
        for (let i = 0; i < 3; i++) this.tone({ freq: 1180, duration: 0.13, gain: 0.3, at: i * 0.18, type: 'square' });
        break;
      case 'urgent':
        this.tone({ freq: 880, duration: 0.15, gain: 0.26 });
        this.tone({ freq: 1170, duration: 0.18, gain: 0.26, at: 0.17 });
        break;
      case 'routine':
        this.tone({ freq: 660, duration: 0.2, gain: 0.2 });
        break;
      default:
        this.tone({ freq: 520, duration: 0.13, gain: 0.16 });
        this.tone({ freq: 780, duration: 0.15, gain: 0.16, at: 0.13 });
    }
  }

  /** A critical alert keeps ringing until a person acknowledges it. */
  startRepeat(level, intervalMs = 4000) {
    this.stopRepeat();
    this.play(level);
    this.repeatTimer = setInterval(() => this.play(level), intervalMs);
  }

  stopRepeat() {
    clearInterval(this.repeatTimer);
    this.repeatTimer = null;
  }

  /** A short confirmation blip for the monitor side. */
  confirm() {
    if (!this.unlock()) return;
    this.tone({ freq: 720, duration: 0.09, gain: 0.14 });
    this.tone({ freq: 1080, duration: 0.11, gain: 0.14, at: 0.09 });
  }
}

const VIBRATION = {
  critical: [220, 90, 220, 90, 220],
  urgent: [180, 100, 180],
  routine: [130],
  info: [60],
};

export function vibrate(level) {
  try { navigator.vibrate?.(VIBRATION[level] || VIBRATION.info); } catch { /* unsupported */ }
}
