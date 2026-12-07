// Node test of the head-tracking logic with synthetic face poses.
//   node tests/headtrack.test.mjs
import assert from 'node:assert/strict';
import { HeadTracker } from '../web/js/headtrack.js';

// column-major 4x4 for a head turned `deg` to the listener's left (+ noise)
const pose = (deg, noise = 0) => {
  const a = ((deg + (Math.random() - 0.5) * 2 * noise) * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, -50, 1]);
};

let yaw = 0;
const states = [];
const t = new HeadTracker((y) => { yaw = y; }, (st) => states.push(st));
t.running = true;
t.recenter();
let now = 0;
const feed = (deg, frames, noise = 0) => {
  for (let i = 0; i < frames; i++) { now += 1000 / 60; t.ingest(deg === null ? null : pose(deg, noise), now); }
};

// calibrate while the face looks 7 deg off-camera: that becomes "front"
feed(7, 30, 0.3);
assert.equal(t.state, 'tracking');
assert.ok(Math.abs(yaw) < 0.5, `front after calibration, got ${yaw}`);

// turn 40 deg left and hold for 2 s
feed(47, 120, 0.3);
assert.ok(Math.abs(yaw - 40) < 1.0, `follows turn: ${yaw.toFixed(2)}`);
const settled = yaw;

// keep holding for 5 s: direction must not drift back
feed(47, 300, 0.3);
assert.ok(Math.abs(yaw - 40) < 1.0, `held: ${yaw.toFixed(2)}`);

// face lost for 5 s while the head is turned: last direction is kept
feed(null, 300);
assert.equal(t.state, 'holding');
assert.ok(Math.abs(yaw - settled) < 1.0, `kept while face lost: ${yaw.toFixed(2)}`);

// precision: jitter while still (noise +-0.3 deg per frame) stays small
const ys = [];
const orig = t.onYaw;
t.onYaw = (y) => { yaw = y; ys.push(y); };
feed(47, 300, 0.3);
const sd = Math.sqrt(ys.reduce((a, v) => a + (v - 40) ** 2, 0) / Math.max(ys.length, 1));
assert.ok(sd < 0.3, `steady jitter sd ${sd.toFixed(3)}`);
t.onYaw = orig;

// responsiveness: a 30 deg turn completes (90 %) quickly
let ms = 0;
for (let i = 0; i < 60; i++) { now += 1000 / 60; ms += 1000 / 60; t.ingest(pose(17), now); if (Math.abs(yaw - 10) < 3) break; }
assert.ok(ms <= 250, `turn latency ${ms.toFixed(0)} ms`);

// turning right is negative
feed(-23, 120);
assert.ok(Math.abs(yaw + 30) < 1.0, `right turn: ${yaw.toFixed(2)}`);

// ---- motion-to-sound: a natural head turn through the whole delay chain ----
// The camera sees the head at capture time; the pose arrives FRAME_AGE ms
// later; what the tracker outputs is heard AUDIO ms after that. Compare the
// heard direction with the true head direction over time.
const FRAME_AGE = 40, AUDIO = 25;
const minJerk = (t, t0, dur, a, b) => {
  const x = Math.min(Math.max((t - t0) / dur, 0), 1);
  return a + (b - a) * (10 * x ** 3 - 15 * x ** 4 + 6 * x ** 5);
};
// turn 0 -> 40 deg in 400 ms, hold, back to -20 deg in 500 ms, hold
const head = (ms) => (ms < 1500 ? minJerk(ms, 500, 400, 0, 40) : minJerk(ms, 2000, 500, 40, -20));
function chain(predict) {
  let out = 0;
  const tr = new HeadTracker((y) => { out = y; }, null, () => AUDIO / 1000);
  tr.predict = predict;
  tr.running = true;
  tr.offset = 0;
  tr.state = 'tracking';
  const outs = [];                           // [time the tracker produced it, yaw]
  for (let cap = 0; cap < 3500; cap += 1000 / 60) {
    tr.ingest(pose(head(cap), 0.3), cap + FRAME_AGE, FRAME_AGE);
    outs.push([cap + FRAME_AGE, out]);
  }
  // heard direction at time t = latest tracker output from before t - AUDIO
  const heard = (t) => { let y = 0; for (const [ot, v] of outs) { if (ot <= t - AUDIO) y = v; else break; } return y; };
  const err = [], lagSearch = [];
  for (let t = 400; t < 3300; t += 2) err.push(heard(t) - head(t));
  for (let lag = 0; lag <= 200; lag += 2) {
    let e = 0;
    for (let t = 400; t < 3300; t += 4) e += (heard(t) - head(t - lag)) ** 2;
    lagSearch.push([lag, e]);
  }
  const lag = lagSearch.reduce((a, b) => (b[1] < a[1] ? b : a))[0];
  let over = 0;                              // overshoot past the end positions
  for (let t = 900; t < 2000; t += 2) over = Math.max(over, heard(t) - 40);
  for (let t = 2500; t < 3500; t += 2) over = Math.max(over, -20 - heard(t));
  const rms = Math.sqrt(err.reduce((a, v) => a + v * v, 0) / err.length);
  return { lag, over, rms };
}
const base = chain(false), pred = chain(true);
assert.ok(pred.lag < base.lag * 0.6, `prediction must cut the motion-to-sound lag: ${base.lag} -> ${pred.lag} ms`);
assert.ok(pred.over < 2.0, `overshoot when the head stops ${pred.over.toFixed(2)} deg`);
console.log(`motion-to-sound (camera ${FRAME_AGE} ms + audio ${AUDIO} ms): lag ${base.lag} -> ${pred.lag} ms,` +
  ` rms error ${base.rms.toFixed(1)} -> ${pred.rms.toFixed(1)} deg, overshoot ${pred.over.toFixed(2)} deg`);

console.log(`head tracking OK: holds direction, holds through face loss, jitter sd ${sd.toFixed(3)} deg, 90% of a 30 deg turn in ${ms.toFixed(0)} ms`);
