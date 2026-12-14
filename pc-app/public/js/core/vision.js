/**
 * Loads the MediaPipe hand-landmark model and wraps it in a detector that is
 * safe to call from a render loop.
 *
 * The task files come from the local /vendor folder when `npm run vendor` has
 * been run, and from a CDN otherwise. Wards with locked-down networks get the
 * offline path; a first-time user who just wants to try it gets zero setup.
 */

let modulePromise = null;

async function loadModule(bundleUrl) {
  if (!modulePromise) {
    modulePromise = import(/* @vite-ignore */ bundleUrl).catch((err) => {
      modulePromise = null;
      throw new Error(
        `Could not load the hand-tracking library from ${bundleUrl}. ` +
        'If this machine has no internet access, run "npm run vendor" once on a machine that does. ' +
        `(${err.message})`,
      );
    });
  }
  return modulePromise;
}

export class HandDetector {
  constructor(landmarker, vision, rebuild) {
    this.landmarker = landmarker;
    this.vision = vision;
    this.rebuild = rebuild;
    this.lastTimestamp = 0;
    this.failures = 0;
    this.recovering = false;
    this.onTrouble = null;
  }

  /**
   * @param {CanvasImageSource} image
   * @param {number} timestampMs must strictly increase between calls
   * @returns {{landmarks:Array, handedness:Array}|null}
   */
  detect(image, timestampMs) {
    // MediaPipe rejects a repeated or rewound timestamp outright, and a paused
    // tab or a re-used bitmap can easily produce one.
    const ts = timestampMs <= this.lastTimestamp ? this.lastTimestamp + 1 : timestampMs;
    this.lastTimestamp = ts;
    try {
      const result = this.landmarker.detectForVideo(image, ts);
      this.failures = 0;
      if (!result?.landmarks?.length) return null;
      return { landmarks: result.landmarks, handedness: result.handedness || [] };
    } catch (err) {
      // A single bad frame (a closed bitmap, a zero-sized video) is normal and
      // must not take down the loop. A run of them means the WebGL context was
      // lost — which happens when a laptop switches GPUs, wakes from sleep, or
      // the driver resets — and the only cure is to build the model again.
      this.failures += 1;
      if (this.failures === 1) console.warn('[vision] detect failed', err);
      if (this.failures >= 15 && !this.recovering) this.recover();
      return null;
    }
  }

  async recover() {
    if (!this.rebuild || this.recovering) return;
    this.recovering = true;
    this.onTrouble?.('Restarting hand recognition…');
    console.warn('[vision] rebuilding the detector after repeated failures');
    try {
      try { this.landmarker.close(); } catch { /* already gone */ }
      const fresh = await this.rebuild();
      this.landmarker = fresh.landmarker;
      this.lastTimestamp = 0;
      this.failures = 0;
      this.onTrouble?.(null);
    } catch (err) {
      console.error('[vision] could not rebuild the detector', err);
      this.onTrouble?.('Hand recognition stopped. Reload the page to restart it.');
    } finally {
      this.recovering = false;
    }
  }

  close() {
    try { this.landmarker.close(); } catch { /* already closed */ }
  }
}

export async function createDetector({ bundle, wasm, model, maxHands = 2, onProgress, delegate = 'GPU' }) {
  onProgress?.('Loading hand tracking…');
  const vision = await loadModule(bundle);
  const { FilesetResolver, HandLandmarker } = vision;

  onProgress?.('Starting the recogniser…');
  const fileset = await FilesetResolver.forVisionTasks(wasm);

  const options = (delegate) => ({
    baseOptions: { modelAssetPath: model, delegate },
    runningMode: 'VIDEO',
    // Two hands, not one. A patient may have one arm cannulated, splinted or
    // under a blanket, and the model occasionally locks onto a face or a
    // crumpled sheet for a frame; tracking both and choosing lets us ignore
    // the wrong one instead of being stuck with it.
    numHands: maxHands,
    // Detection is deliberately permissive and the decision is made later, by
    // the classifier and the hold timer. Being strict here loses hands in poor
    // light without making anything safer — nothing fires on one frame anyway.
    minHandDetectionConfidence: 0.4,
    minHandPresenceConfidence: 0.4,
    minTrackingConfidence: 0.4,
  });

  const build = async () => {
    if (delegate === 'CPU') {
      return { landmarker: await HandLandmarker.createFromOptions(fileset, options('CPU')) };
    }
    try {
      return { landmarker: await HandLandmarker.createFromOptions(fileset, options('GPU')) };
    } catch (err) {
      // Plenty of ward PCs, thin clients and older tablets have no usable
      // WebGL path. Slower is fine; not working is not.
      console.warn('[vision] GPU delegate unavailable, falling back to CPU', err);
      onProgress?.('No graphics acceleration — using the processor…');
      return { landmarker: await HandLandmarker.createFromOptions(fileset, options('CPU')) };
    }
  };

  const { landmarker } = await build();
  onProgress?.('Ready');
  return new HandDetector(landmarker, vision, build);
}
