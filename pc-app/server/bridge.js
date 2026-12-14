import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { config, ensureFfmpeg } from './config.js';
import { logger, redact } from './log.js';

const log = logger('bridge');

const SOI = Buffer.from([0xff, 0xd8]); // JPEG start-of-image
const EOI = Buffer.from([0xff, 0xd9]); // JPEG end-of-image
const MAX_BUFFER = 8 * 1024 * 1024;    // guard against a stream that never yields a full frame
const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000, 30000];

/**
 * One ffmpeg process per camera, shared by every browser watching it.
 * Ten nurses opening the same feed costs one connection to the camera,
 * not ten — old NVRs cap concurrent RTSP sessions aggressively.
 */
class CameraStream extends EventEmitter {
  constructor(camera) {
    super();
    this.setMaxListeners(0);
    this.camera = camera;
    this.proc = null;
    this.buffer = Buffer.alloc(0);
    this.subscribers = new Set();
    this.status = 'idle';
    this.lastError = null;
    this.failures = 0;
    this.frames = 0;
    this.bytes = 0;
    this.lastFrameAt = 0;
    this.startedAt = 0;
    this.retryTimer = null;
    this.idleTimer = null;
    this.statsTimer = null;
    this.nextSlot = 0;
    this.stderrTail = [];
    // Rolling window, so the reported rate reflects the feed right now rather
    // than an average since the stream started.
    this.window = { since: Date.now(), frames: 0, bytes: 0 };
    this.rate = { fps: 0, kbps: 0 };
  }

  sampleRate() {
    const elapsed = Date.now() - this.window.since;
    if (elapsed < 500) return this.rate;
    this.rate = {
      fps: Math.round((this.window.frames / (elapsed / 1000)) * 10) / 10,
      kbps: Math.round((this.window.bytes * 8) / elapsed),
    };
    this.window = { since: Date.now(), frames: 0, bytes: 0 };
    return this.rate;
  }

  ffmpegArgs(bin) {
    const url = this.camera.url;
    const isRtsp = /^rtsps?:\/\//i.test(url);
    const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin'];

    if (isRtsp) {
      // TCP transport: UDP silently shreds frames across wifi and cheap switches.
      args.push('-rtsp_transport', this.camera.transport === 'udp' ? 'udp' : 'tcp');
      // 8 second connect timeout, in microseconds. The option name differs
      // between ffmpeg generations; config probed which one this build has.
      args.push(`-${config.rtspTimeoutFlag}`, '8000000');
      // Live-stream tuning, and only for live streams: -fflags nobuffer stops
      // an HTTP-served file from demuxing at all, so it stays on the RTSP path
      // where it belongs.
      args.push('-fflags', 'nobuffer');
    }
    args.push('-flags', 'low_delay');
    // Start decoding quickly instead of probing the stream for seconds first.
    args.push('-analyzeduration', '1000000', '-probesize', '1000000');
    args.push('-i', url);

    if (this.camera.audio !== true) args.push('-an');
    args.push(
      // Note what is NOT here: an fps filter. Live camera streams routinely
      // carry no usable timestamps, and ffmpeg then assumes a 25 fps timebase.
      // Asking it for 12 fps makes it drop 13 frames in every 25 of whatever
      // the camera actually sends — a 15 fps camera comes out at 7. Frames are
      // passed through at the source rate and paced against the wall clock in
      // publish(), which behaves the same way for every kind of camera.
      //
      // format=yuvj420p is not optional either: the MJPEG encoder refuses
      // limited-range YUV, which is exactly what every H.264 camera sends, and
      // fails with a bare "Invalid argument" if you leave it out.
      '-vf', `scale=${config.bridge.width}:-2:flags=fast_bilinear,format=yuvj420p`,
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', String(config.bridge.quality),
      '-',
    );
    void bin;
    return args;
  }

  async start() {
    if (this.proc || this.retryTimer) return;
    const bin = await ensureFfmpeg();
    if (!bin) {
      this.setStatus('error', 'ffmpeg is not installed, so IP/CCTV cameras cannot be read.');
      return;
    }

    this.setStatus('connecting');
    this.stderrTail = [];
    const args = this.ffmpegArgs(bin);
    log.info('starting', { camera: this.camera.id, url: redact(this.camera.url) });

    let proc;
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.setStatus('error', `Could not launch ffmpeg: ${err.message}`);
      this.scheduleRetry();
      return;
    }
    this.proc = proc;
    this.startedAt = Date.now();

    proc.stdout.on('data', (chunk) => this.ingest(chunk));
    proc.stderr.on('data', (chunk) => {
      const text = redact(chunk.toString());
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 8) this.stderrTail.shift();
      }
    });

    proc.on('error', (err) => {
      this.lastError = err.message;
      this.setStatus('error', err.message);
    });

    proc.on('close', (code, signal) => {
      if (this.proc !== proc) return; // superseded by a newer process
      this.proc = null;
      this.buffer = Buffer.alloc(0);
      if (this.stopping) {
        this.setStatus('idle');
        return;
      }
      const hint = this.explain(this.stderrTail.join(' '));
      log.warn('ffmpeg exited', { camera: this.camera.id, code, signal, hint });
      this.setStatus('reconnecting', hint);
      this.scheduleRetry();
    });
  }

  /** Turns ffmpeg's diagnostics into something a nurse or a ward IT lead can act on. */
  explain(stderr) {
    const s = (stderr || '').toLowerCase();
    if (s.includes('401') || s.includes('unauthorized')) return 'Camera rejected the username or password.';
    if (s.includes('404') || s.includes('not found')) return 'Stream path not found — check the URL after the host name.';
    if (s.includes('connection refused')) return 'Camera refused the connection — wrong port, or RTSP is turned off.';
    if (s.includes('timed out') || s.includes('timeout')) return 'Camera did not answer in time — check the address and the network.';
    if (s.includes('no route to host') || s.includes('network is unreachable')) return 'No network route to the camera.';
    if (s.includes('invalid data found')) return 'Stream opened but the video could not be decoded.';
    // Nothing recognised: pass ffmpeg's own last words through rather than a
    // generic message, because that line is what makes a novel failure
    // diagnosable at all.
    const lastLine = (this.stderrTail.at(-1) || '').replace(/^\[[^\]]*\]\s*/, '').trim();
    if (lastLine.length > 8) return `Stream failed: ${lastLine.slice(0, 180)}`;
    return this.lastError || 'Stream ended unexpectedly.';
  }

  scheduleRetry() {
    if (this.stopping || this.subscribers.size === 0) return;
    const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
    this.failures += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.start();
    }, delay);
    this.retryTimer.unref?.();
    this.emit('status', this.snapshot({ retryInMs: delay }));
  }

  /**
   * Split the raw MJPEG byte stream back into whole JPEGs. Inside a baseline
   * JPEG every literal 0xFF in the entropy-coded data is byte-stuffed as
   * 0xFF00, so scanning for the FFD8/FFD9 markers is safe.
   */
  ingest(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    for (;;) {
      const start = this.buffer.indexOf(SOI);
      if (start < 0) {
        // Nothing usable yet; do not let junk accumulate forever.
        if (this.buffer.length > MAX_BUFFER) this.buffer = Buffer.alloc(0);
        return;
      }
      const end = this.buffer.indexOf(EOI, start + 2);
      if (end < 0) {
        if (start > 0) this.buffer = this.buffer.subarray(start);
        if (this.buffer.length > MAX_BUFFER) {
          log.warn('oversized frame buffer, resyncing', { camera: this.camera.id });
          this.buffer = Buffer.alloc(0);
        }
        return;
      }
      const frame = this.buffer.subarray(start, end + 2);
      this.buffer = this.buffer.subarray(end + 2);
      this.publish(frame);
    }
  }

  publish(frame) {
    const now = Date.now();

    // Wall-clock pacing to the configured frame rate. Slots advance from the
    // previous slot rather than from the moment a frame happened to arrive, so
    // ordinary jitter in a camera's delivery does not cost every second frame
    // the way a plain minimum-gap check does. Math.max keeps it from building
    // up a debt of missed slots when a camera is slower than the target or
    // stalls for a while.
    const interval = 1000 / config.bridge.fps;
    if (!this.nextSlot) this.nextSlot = now;
    if (now + interval * 0.25 < this.nextSlot) return;

    // Advance from the previous slot, not from the moment this frame arrived.
    // Measuring from the arrival pushes each slot slightly past the next
    // frame, and the two rates beat against each other until every second
    // frame is discarded — a 15 fps camera comes out at 8.
    this.nextSlot += interval;
    // Resync only after a real stall, so a camera that went away for ten
    // seconds does not come back owing a hundred frames.
    if (this.nextSlot < now - interval) this.nextSlot = now;

    this.frames += 1;
    this.bytes += frame.length;
    this.window.frames += 1;
    this.window.bytes += frame.length;
    this.lastFrameAt = now;
    if (this.status !== 'live') {
      this.failures = 0;
      this.setStatus('live');
      this.startStatsTimer();
    }
    for (const socket of this.subscribers) {
      if (socket.readyState !== socket.OPEN) continue;
      // Never queue behind a slow phone: skip its frame instead. Latency
      // matters far more than completeness for gesture input.
      if (socket.bufferedAmount > 512 * 1024) continue;
      try { socket.send(frame, { binary: true }); } catch { /* dropped below */ }
    }
  }

  /**
   * While live, resend the stats every couple of seconds. Without this the
   * monitor's "12 fps" pill would show whatever the rate happened to be in
   * the first instant and then never move, hiding a feed that has quietly
   * degraded to two frames a second.
   */
  startStatsTimer() {
    clearInterval(this.statsTimer);
    this.statsTimer = setInterval(() => {
      if (this.status !== 'live') return;
      // Frames stopped arriving even though ffmpeg is still alive: say so
      // rather than letting the browser believe the room is being watched.
      if (Date.now() - this.lastFrameAt > 5000) {
        this.setStatus('reconnecting', 'The camera stopped sending pictures.');
        return;
      }
      this.sampleRate();
      const payload = this.snapshot();
      for (const socket of this.subscribers) {
        if (socket.readyState === socket.OPEN) {
          try { socket.send(JSON.stringify(payload)); } catch { /* ignore */ }
        }
      }
    }, 2000);
    this.statsTimer.unref?.();
  }

  setStatus(status, message) {
    if (status !== 'live') clearInterval(this.statsTimer);
    this.status = status;
    if (message) this.lastError = message;
    const payload = this.snapshot();
    this.emit('status', payload);
    for (const socket of this.subscribers) {
      if (socket.readyState === socket.OPEN) {
        try { socket.send(JSON.stringify(payload)); } catch { /* ignore */ }
      }
    }
  }

  snapshot(extra = {}) {
    return {
      type: 'status',
      camera: this.camera.id,
      name: this.camera.name,
      status: this.status,
      message: this.status === 'live' ? null : this.lastError,
      fps: this.rate.fps,
      frames: this.frames,
      kbps: this.rate.kbps,
      viewers: this.subscribers.size,
      ...extra,
    };
  }

  subscribe(socket) {
    this.subscribers.add(socket);
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.stopping = false;
    if (socket.readyState === socket.OPEN) {
      try { socket.send(JSON.stringify(this.snapshot())); } catch { /* ignore */ }
    }
    if (!this.proc && !this.retryTimer) this.start();
    else this.emit('status', this.snapshot());
  }

  unsubscribe(socket) {
    this.subscribers.delete(socket);
    if (this.subscribers.size > 0) return;
    // Grace period: a page reload should not tear down and re-dial the camera.
    this.idleTimer = setTimeout(() => this.stop(), config.bridge.idleShutdownMs);
    this.idleTimer.unref?.();
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.idleTimer);
    clearInterval(this.statsTimer);
    this.retryTimer = null;
    this.idleTimer = null;
    this.statsTimer = null;
    if (this.proc) {
      log.info('stopping', { camera: this.camera.id });
      const proc = this.proc;
      try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      // Some builds ignore SIGTERM while blocked on a dead socket.
      const hard = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
      hard.unref?.();
      this.proc = null;
    }
    this.frames = 0;
    this.bytes = 0;
    this.lastFrameAt = 0;
    this.nextSlot = 0;
    this.startedAt = 0;
    this.window = { since: Date.now(), frames: 0, bytes: 0 };
    this.rate = { fps: 0, kbps: 0 };
    this.setStatus('idle');
  }
}

/** id -> CameraStream */
const streams = new Map();

export function getStream(camera) {
  let stream = streams.get(camera.id);
  if (!stream) {
    stream = new CameraStream(camera);
    streams.set(camera.id, stream);
  } else {
    stream.camera = camera; // pick up edits to the URL without a restart of the app
  }
  return stream;
}

export function dropStream(id) {
  const stream = streams.get(id);
  if (!stream) return;
  stream.stop();
  for (const socket of stream.subscribers) {
    try { socket.close(4001, 'camera removed'); } catch { /* ignore */ }
  }
  streams.delete(id);
}

export function streamStatus(id) {
  const stream = streams.get(id);
  return stream ? stream.snapshot() : { type: 'status', camera: id, status: 'idle', viewers: 0, fps: 0 };
}

export function stopAllStreams() {
  for (const stream of streams.values()) stream.stop();
  streams.clear();
}

/** Grabs a single still, used by the "test this camera" button. */
export async function snapshot(camera, timeoutMs = 15000) {
  const bin = await ensureFfmpeg();
  if (!bin) throw new Error('ffmpeg is not installed, so IP/CCTV cameras cannot be read.');

  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (/^rtsps?:\/\//i.test(camera.url)) {
      args.push('-rtsp_transport', camera.transport === 'udp' ? 'udp' : 'tcp',
        `-${config.rtspTimeoutFlag}`, '8000000');
    }
    args.push('-i', camera.url, '-frames:v', '1',
      '-vf', `scale=${config.bridge.width}:-2,format=yuvj420p`,
      '-f', 'image2', '-vcodec', 'mjpeg', '-q:v', '5', '-');

    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('Camera did not answer within 15 seconds.'));
    }, timeoutMs);
    timer.unref?.();

    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (c) => { stderr += redact(c.toString()); });
    proc.on('error', (err) => { clearTimeout(timer); reject(err); });
    proc.on('close', () => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      if (buf.length > 0) resolve(buf);
      else reject(new Error(stderr.split('\n').filter(Boolean).pop() || 'No image came back from the camera.'));
    });
  });
}
