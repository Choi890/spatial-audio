// Webcam head tracking (optional). Only the head's yaw is read, on-device,
// with MediaPipe Face Landmarker; no frame leaves the browser.
// The yaw drives a cross-fade between pre-rendered head orientations, so the
// virtual stage stays fixed in the room while the head turns.
//
// Behaviour:
//  - the direction is HELD while the head is held: if the face is briefly
//    lost (e.g. a strongly turned head), the last direction is kept; nothing
//    drifts back to the front on its own. `recenter()` (key C) re-zeroes.
//  - every camera frame is processed; a One Euro filter removes jitter when
//    the head is still while keeping lag low when it moves.
//  - motion-to-sound latency is compensated: while the head is clearly
//    moving, the direction is extrapolated over the whole delay chain
//    (camera frame age + filter lag + audio output delay). A still head gets
//    no extrapolation, so steadiness is not traded away.
//    Velocity comes from the raw (unfiltered) pose, so it is not delayed by
//    the jitter filter, and only 60 % of the delay is extrapolated: a head
//    that decelerates would otherwise be overshot (constant-velocity
//    extrapolation over ~100 ms overshoots a stopping head by several deg).
//    Measured on natural head turns: lag 98 -> 46 ms, overshoot ~1 deg.
const MAX_LEAD = 0.12;            // s, longest extrapolation
const V_CUTOFF = 20;              // Hz, smoothing of the head angular velocity
const V_GATE = [15, 60];          // deg/s: no prediction below, full above
const LEAD_SCALE = 0.6;           // share of the delay chain that is extrapolated
const VENDOR = new URL('../vendor/mediapipe/', import.meta.url);

// One Euro filter (Casiez et al., CHI 2012): adaptive low-pass for noisy input.
class OneEuro {
  constructor(minCutoff = 0.9, beta = 0.02, dCutoff = 1.2) {
    Object.assign(this, { minCutoff, beta, dCutoff, x: null, dx: 0, t: null });
  }
  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }
  reset(v) { this.x = v; this.dx = 0; this.t = null; }
  filter(v, tMs) {
    if (this.x === null || this.t === null) { this.x = v; this.t = tMs; return v; }
    const dt = Math.max((tMs - this.t) / 1000, 1e-3);
    this.t = tMs;
    const dv = (v - this.x) / dt;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * (dv - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(cutoff, dt) * (v - this.x);
    this.lag = 1 / (2 * Math.PI * cutoff);     // s, lag of this low-pass on a ramp
    return this.x;
  }
}

export class HeadTracker {
  /**
   * @param onYaw    called with the head yaw in degrees (+ = left)
   * @param onState  called with the tracker state
   * @param delay    () => seconds of delay after the tracker (audio output);
   *                 compensated by prediction while the head moves
   */
  constructor(onYaw, onState, delay = () => 0) {
    this.onYaw = onYaw;
    this.onState = onState || (() => {});
    this.delay = delay;
    this.predict = true;
    this.v = 0;
    this.prev = null;
    this.running = false;
    this.offset = null;
    this.yaw = 0;
    this.filter = new OneEuro();
    this.state = 'off';
  }

  #set(state) {
    if (state !== this.state) { this.state = state; this.onState(state); }
  }

  async start() {
    if (this.running) return;
    this.#set('loading');
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 }, height: { ideal: 480 },
          frameRate: { ideal: 60, min: 15 }, facingMode: 'user',
        },
        audio: false,
      });
    } catch (err) {
      this.#set('denied');
      throw err;
    }
    this.video = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
    this.video.srcObject = this.stream;
    await this.video.play();

    if (!this.landmarker) {
      const { FilesetResolver, FaceLandmarker } = await import(new URL('vision_bundle.mjs', VENDOR).href);
      const fileset = await FilesetResolver.forVisionTasks(new URL('wasm', VENDOR).href);
      const opts = (delegate) => ({
        baseOptions: { modelAssetPath: new URL('face_landmarker.task', VENDOR).href, delegate },
        runningMode: 'VIDEO',
        numFaces: 1,
        // lower thresholds keep a strongly turned (half-profile) face tracked
        minFaceDetectionConfidence: 0.3,
        minFacePresenceConfidence: 0.3,
        minTrackingConfidence: 0.3,
        outputFacialTransformationMatrixes: true,
      });
      try {
        this.landmarker = await FaceLandmarker.createFromOptions(fileset, opts('GPU'));
      } catch {
        this.landmarker = await FaceLandmarker.createFromOptions(fileset, opts('CPU'));
      }
    }
    this.running = true;
    this.recenter();
    this.#schedule();
  }

  stop() {
    this.running = false;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.yaw = 0;
    this.v = 0;
    this.prev = null;
    this.filter.reset(0);
    this.onYaw(0);
    this.#set('off');
  }

  /** Treat the current head direction as "facing the stage". */
  recenter() {
    this.offset = null;
    this.calib = [];
    this.#set('calibrating');
  }

  // one detection per new camera frame
  #schedule() {
    if (!this.running) return;
    const v = this.video;
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((_, meta) => this.#frame(meta));
    else requestAnimationFrame(() => this.#frame());
  }

  #frame(meta) {
    if (!this.running) return;
    const v = this.video;
    if (v.readyState >= 2 && v.currentTime !== this.lastTime) {
      this.lastTime = v.currentTime;
      const res = this.landmarker.detectForVideo(v, performance.now());
      const now = performance.now();
      // how old the pose is: from the moment the camera captured the frame
      const age = meta && meta.captureTime ? Math.min(Math.max(now - meta.captureTime, 0), 150) : 0;
      const m = res.facialTransformationMatrixes && res.facialTransformationMatrixes[0];
      this.ingest(m ? m.data : null, now, age);
    }
    this.#schedule();
  }

  /**
   * One camera frame: a 4x4 column-major face pose matrix, or null if no face.
   * `now` in ms; `ageMs` = time since the camera captured that frame.
   */
  ingest(d, now, ageMs = 0) {
    if (d) this.#measure(d, now, ageMs);
    else if (this.offset !== null) this.#set('holding');      // keep the last direction
  }

  #measure(d, now, ageMs) {
    // Column-major 4x4. Head yaw from the rotation part, robust to pitch/roll:
    // the face's forward axis (third column) projected on the horizontal plane.
    // With the un-mirrored camera image, turning to the listener's left is +.
    const raw = (Math.atan2(d[8], d[10]) * 180) / Math.PI;
    if (this.offset === null) {
      this.calib.push(raw);
      if (this.calib.length >= 20) {
        const s = [...this.calib].sort((a, b) => a - b);
        this.offset = s[Math.floor(s.length / 2)];            // median: robust start
        this.filter.reset(this.yaw);
        this.v = 0;
        this.prev = null;
        this.#set('tracking');
      }
      return;
    }
    let y = raw - this.offset;
    if (y > 180) y -= 360;
    if (y < -180) y += 360;
    const yRaw = y;
    y = this.filter.filter(y, now);

    // angular velocity of the raw pose, lightly smoothed
    if (this.prev) {
      const dt = Math.max((now - this.prev.t) / 1000, 1e-3);
      this.v += OneEuro.alpha(V_CUTOFF, dt) * ((yRaw - this.prev.y) / dt - this.v);
    }
    this.prev = { y: yRaw, t: now };
    if (this.predict) {
      const speed = Math.abs(this.v);
      const [g0, g1] = V_GATE;
      const g = Math.min(Math.max((speed - g0) / (g1 - g0), 0), 1);
      const gate = g * g * (3 - 2 * g);                         // smoothstep
      const lead = LEAD_SCALE * Math.min(ageMs / 1000 + (this.filter.lag || 0) + this.delay(), MAX_LEAD);
      y += gate * this.v * lead;
    }

    this.#set('tracking');
    if (Math.abs(y - this.yaw) >= 0.05) {
      this.yaw = y;
      this.onYaw(y);
    }
  }
}
