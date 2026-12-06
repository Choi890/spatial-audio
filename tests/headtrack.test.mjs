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

console.log(`head tracking OK: holds direction, holds through face loss, jitter sd ${sd.toFixed(3)} deg, 90% of a 30 deg turn in ${ms.toFixed(0)} ms`);
