// Webcam head tracking (optional). Only the head's yaw is read, on-device,
// with MediaPipe Face Landmarker; no frame leaves the browser.
// The yaw drives a cross-fade between pre-rendered head orientations, so the
// virtual stage stays in front of the listener's room, as with head-tracked
// spatial audio.
const VENDOR = new URL('../vendor/mediapipe/', import.meta.url);

export class HeadTracker {
  constructor(onYaw, onState) {
    this.onYaw = onYaw;
    this.onState = onState || (() => {});
    this.running = false;
    this.offset = null;
    this.yaw = 0;
  }

  async start() {
    if (this.running) return;
    this.onState('loading');
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: 'user', frameRate: { ideal: 30 } },
        audio: false,
      });
    } catch (err) {
      this.onState('denied');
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
        outputFacialTransformationMatrixes: true,
      });
      try {
        this.landmarker = await FaceLandmarker.createFromOptions(fileset, opts('GPU'));
      } catch {
        this.landmarker = await FaceLandmarker.createFromOptions(fileset, opts('CPU'));
      }
    }
    this.running = true;
    this.offset = null;
    this.calib = [];
    this.lastSeen = performance.now();
    this.onState('calibrating');
    this.#loop();
  }

  stop() {
    this.running = false;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.yaw = 0;
    this.onYaw(0);
    this.onState('off');
  }

  /** Treat the current head direction as "facing the stage". */
  recenter() {
    this.offset = null;
    this.calib = [];
    this.onState('calibrating');
  }

  #loop() {
    if (!this.running) return;
    const v = this.video;
    if (v.readyState >= 2 && v.currentTime !== this.lastTime) {
      this.lastTime = v.currentTime;
      const now = performance.now();
      const res = this.landmarker.detectForVideo(v, now);
      const m = res.facialTransformationMatrixes && res.facialTransformationMatrixes[0];
      if (m) {
        // column-major 4x4; rotation about the vertical axis. With the
        // un-mirrored camera image, turning the head to the listener's left
        // gives a positive value (canonical face x axis = image right).
        const d = m.data;
        const raw = (Math.atan2(d[8], d[10]) * 180) / Math.PI;
        this.lastSeen = now;
        if (this.offset === null) {
          this.calib.push(raw);
          if (this.calib.length >= 15) {
            this.offset = this.calib.reduce((a, b) => a + b, 0) / this.calib.length;
            this.onState('tracking');
          }
        } else {
          this.#update(raw - this.offset);
        }
      } else if (now - this.lastSeen > 1000) {
        this.#update(0, 0.05); // face lost: drift gently back to the front
      }
    }
    requestAnimationFrame(() => this.#loop());
  }

  #update(target, rate) {
    // adaptive smoothing: steady when still, responsive when turning
    const delta = target - this.yaw;
    const a = rate ?? Math.min(0.6, 0.12 + Math.abs(delta) / 40);
    this.yaw += delta * a;
    if (Math.abs(delta) > 0.3 || rate) this.onYaw(this.yaw);
  }
}
