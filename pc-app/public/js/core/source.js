/**
 * Video input, normalised.
 *
 * The recognition loop should not care whether pixels came from a laptop
 * webcam or a ten-year-old RTSP dome camera down the corridor, so both are
 * exposed the same way: start(), getFrame(), stop(), plus status events.
 *
 * getFrame() hands back whatever the browser can draw and MediaPipe can read
 * directly — a <video> element for webcams, an ImageBitmap for bridged
 * streams — with a frame counter so the loop can skip work when nothing new
 * has arrived.
 */

const BACKOFF = [500, 1000, 2000, 4000, 8000, 15000];

class FrameSource extends EventTarget {
  constructor() {
    super();
    this.frameId = 0;
    this.status = 'idle';
  }

  on(type, handler) {
    this.addEventListener(type, (e) => handler(e.detail));
    return this;
  }

  setStatus(status, message = null, extra = {}) {
    this.status = status;
    this.dispatchEvent(new CustomEvent('status', { detail: { status, message, ...extra } }));
  }
}

export class WebcamSource extends FrameSource {
  constructor({ deviceId, width = 960, height = 540 } = {}) {
    super();
    this.deviceId = deviceId;
    this.width = width;
    this.height = height;
    this.kind = 'webcam';
    this.mirror = true; // a webcam feed people watch themselves in should mirror
    this.video = document.createElement('video');
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
    this.lastTime = -1;
  }

  async start() {
    this.setStatus('connecting');
    if (!navigator.mediaDevices?.getUserMedia) {
      this.setStatus('error', 'This browser will not share a camera over an insecure connection. Open the page on http://localhost, or use an IP camera instead.');
      throw new Error('getUserMedia unavailable');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          deviceId: this.deviceId ? { exact: this.deviceId } : undefined,
          width: { ideal: this.width },
          height: { ideal: this.height },
          frameRate: { ideal: 30 },
        },
      });
    } catch (err) {
      const message = err.name === 'NotAllowedError'
        ? 'Camera access was blocked. Allow it in the browser address bar and reload.'
        : err.name === 'NotFoundError'
          ? 'No camera was found on this computer.'
          : `Could not open the camera: ${err.message}`;
      this.setStatus('error', message);
      throw err;
    }

    this.video.srcObject = this.stream;

    // play() is a request, not a guarantee. On a <video> that is never put in
    // the document — which this one is not, it exists only to be drawn from —
    // the promise can reject, or simply never settle, while frames arrive
    // perfectly well anyway. Awaiting it bare leaves the camera stuck on
    // "starting" for ever with nothing to report, so it gets a deadline and
    // its outcome is ignored.
    await Promise.race([
      this.video.play().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);

    // Readiness is decided by pixels, not by play(): some devices report 0x0
    // for a frame or two, and some never resolve play() at all.
    await new Promise((resolve) => {
      if (this.video.videoWidth > 0) return resolve();
      this.video.addEventListener('loadeddata', resolve, { once: true });
      this.video.addEventListener('loadedmetadata', resolve, { once: true });
      setTimeout(resolve, 3000);
    });

    if (!this.video.videoWidth) {
      const message = 'The camera opened but sent no picture. Close anything else using it, then reload.';
      this.setStatus('error', message);
      throw new Error(message);
    }

    // A camera unplugged mid-shift must surface, not freeze on the last frame.
    for (const track of this.stream.getVideoTracks()) {
      track.addEventListener('ended', () => this.setStatus('error', 'The camera was disconnected.'));
    }
    this.setStatus('live');
  }

  getFrame() {
    const video = this.video;
    if (!video.videoWidth || video.readyState < 2) return null;

    // Always hand back the current picture, and only advance the id when the
    // camera has genuinely decoded something new. Returning null on a repeat
    // would be read further up as "no hand in view" — and since a 30fps camera
    // has nothing new on half the frames of a 60fps render loop, that alone
    // was enough to drain hold progress faster than holding could build it.
    if (video.currentTime !== this.lastTime) {
      this.lastTime = video.currentTime;
      this.frameId += 1;
    }
    return { image: video, width: video.videoWidth, height: video.videoHeight, id: this.frameId };
  }

  stop() {
    for (const track of this.stream?.getTracks() || []) track.stop();
    this.stream = null;
    this.video.srcObject = null;
    this.setStatus('idle');
  }

  static async listDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices
        .filter((d) => d.kind === 'videoinput')
        .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Camera ${i + 1}` }));
    } catch {
      return [];
    }
  }
}

/**
 * An IP/CCTV camera, arriving as individual JPEGs over a WebSocket from the
 * server-side ffmpeg bridge.
 *
 * Decoding is deliberately lossy under pressure: if a frame is still being
 * turned into a bitmap when the next one lands, the older one is thrown away.
 * A gesture recogniser wants the most recent frame, never a backlog.
 */
export class BridgeSource extends FrameSource {
  constructor({ cameraId, name, token = '', mirror = false }) {
    super();
    this.cameraId = cameraId;
    this.name = name;
    this.token = token;
    this.kind = 'bridge';
    this.mirror = mirror;
    this.bitmap = null;
    this.pending = null;
    this.decoding = false;
    this.attempt = 0;
    this.stopped = false;
    this.stats = { fps: 0, kbps: 0 };
    this.lastFrameAt = 0;
  }

  async start() {
    this.stopped = false;
    this.open();
  }

  open() {
    if (this.stopped) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const params = new URLSearchParams({ camera: this.cameraId });
    if (this.token) params.set('token', this.token);
    this.setStatus('connecting');

    let socket;
    try {
      socket = new WebSocket(`${proto}//${location.host}/bridge?${params}`);
    } catch {
      return this.scheduleReconnect();
    }
    socket.binaryType = 'arraybuffer';
    this.socket = socket;

    socket.addEventListener('open', () => { this.attempt = 0; });

    socket.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'status') {
            this.stats = { fps: msg.fps, kbps: msg.kbps };
            this.setStatus(msg.status, msg.message, { fps: msg.fps, kbps: msg.kbps, viewers: msg.viewers });
          }
        } catch { /* ignore malformed status */ }
        return;
      }
      this.accept(event.data);
    });

    socket.addEventListener('close', (event) => {
      if (this.socket === socket) this.socket = null;
      if (this.stopped) return;
      if (event.code === 4001) return this.setStatus('error', 'This camera was removed.');
      if (event.code === 1006 && this.attempt === 0) {
        this.setStatus('error', 'The server refused the camera stream. Check the access password.');
      }
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => { /* close follows */ });
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = BACKOFF[Math.min(this.attempt, BACKOFF.length - 1)];
    this.attempt += 1;
    this.setStatus('reconnecting', `Lost the camera stream. Retrying in ${Math.round(delay / 1000)}s…`, { retryInMs: delay });
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  accept(buffer) {
    this.pending = buffer;
    if (this.decoding) return; // the newest pending frame wins when we finish
    this.drain();
  }

  async drain() {
    this.decoding = true;
    while (this.pending && !this.stopped) {
      const buffer = this.pending;
      this.pending = null;
      try {
        const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/jpeg' }));
        this.bitmap?.close?.();
        this.bitmap = bitmap;
        this.frameId += 1;
        this.lastFrameAt = performance.now();
      } catch {
        // A torn JPEG during a reconnect: drop it and take the next one.
      }
    }
    this.decoding = false;
  }

  getFrame() {
    if (!this.bitmap) return null;
    return { image: this.bitmap, width: this.bitmap.width, height: this.bitmap.height, id: this.frameId };
  }

  /** True when frames have dried up even though the socket still looks fine. */
  isStalled(thresholdMs = 4000) {
    return this.status === 'live' && this.lastFrameAt > 0 && performance.now() - this.lastFrameAt > thresholdMs;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.socket) {
      try { this.socket.close(1000, 'bye'); } catch { /* ignore */ }
      this.socket = null;
    }
    this.bitmap?.close?.();
    this.bitmap = null;
    this.pending = null;
    this.setStatus('idle');
  }
}
