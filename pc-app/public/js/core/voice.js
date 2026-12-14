/**
 * Saying things out loud, in the room, to somebody who may not be looking.
 *
 * A patient with their eyes shut, their glasses off, or their face turned to
 * the wall gets nothing from a screen. The one moment that matters — "help is
 * coming" — has to reach them without their having to look at anything.
 *
 * Three sources, in order of how good they sound:
 *
 *   1. A clip rendered ahead of time by a real neural voice (see phrases.js).
 *   2. The browser's own speech engine, which ranges from decent on iOS to
 *      openly robotic on a Windows box, and is missing entirely on some
 *      Android WebViews.
 *   3. Silence, which is what a display in a room with no speaker does anyway.
 *
 * Nothing here throws. A display that cannot talk is still a working display.
 */

import { PHRASES } from './phrases.js';

const CLIP_DIR = '/audio';

export class Voice {
  constructor({ dir = CLIP_DIR } = {}) {
    this.dir = dir;
    this.clips = new Map();
    /** Whether the browser has let us make a sound yet. */
    this.unlocked = false;
    this.blocked = false;
    this.preload();
  }

  /**
   * Fetch every clip up front.
   *
   * A display sits idle for hours and then has to speak within a second of an
   * emergency. Loading the audio at that moment — over wifi that may have just
   * dropped — is exactly the wrong time.
   */
  preload() {
    for (const key of Object.keys(PHRASES)) {
      // mp3 when ffmpeg was around to shrink it, wav when it was not.
      this.load(key, ['mp3', 'wav']);
    }
  }

  load(key, [ext, ...rest]) {
    if (!ext) {
      this.clips.delete(key);
      return;
    }
    const audio = new Audio(`${this.dir}/${key}.${ext}`);
    audio.preload = 'auto';
    // A missing file is expected when nobody has run `npm run voice`; the
    // fallback covers it and there is nothing useful to say about it here.
    audio.addEventListener('error', () => this.load(key, rest), { once: true });
    this.clips.set(key, audio);
  }

  /**
   * Spend a real user gesture on permission to make noise later.
   *
   * Browsers refuse audio until someone has interacted with the page, and this
   * display is designed to be left alone for weeks. So the single tap it ever
   * receives — the Start button — is used to prime playback.
   */
  unlock() {
    if (this.unlocked) return Promise.resolve(true);
    const probe = this.clips.values().next().value;
    if (!probe) {
      this.unlocked = true;
      return Promise.resolve(true);
    }
    probe.muted = true;
    return probe.play()
      .then(() => {
        probe.pause();
        probe.currentTime = 0;
        probe.muted = false;
        this.unlocked = true;
        this.blocked = false;
        return true;
      })
      .catch(() => {
        probe.muted = false;
        this.blocked = true;
        return false;
      });
  }

  /**
   * Say one phrase. Never queues: if something newer needs saying, the older
   * line is already out of date.
   */
  say(key) {
    const clip = this.clips.get(key);
    if (clip) {
      try {
        clip.pause();
        clip.currentTime = 0;
        const played = clip.play();
        if (played && typeof played.catch === 'function') {
          played.catch(() => {
            this.blocked = true;
            this.speak(PHRASES[key]);
          });
        }
        return 'clip';
      } catch {
        /* fall through to the browser's own engine */
      }
    }
    return this.speak(PHRASES[key]) ? 'synth' : 'silent';
  }

  /** The browser's built-in engine. Worse, but present more often than not. */
  speak(text) {
    if (!text) return false;
    try {
      if (!('speechSynthesis' in window)) return false;
      speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = 0.95;
      speechSynthesis.speak(utterance);
      return true;
    } catch {
      return false;
    }
  }
}
