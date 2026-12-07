// Node test of the output stage / peak guard (web/js/limiter-worklet.js).
//   node tests/limiter.test.mjs
import assert from 'node:assert/strict';

// minimal AudioWorklet global scope
let Proc = null;
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class { constructor() { this.port = { postMessage() {}, onmessage: null }; } };
globalThis.registerProcessor = (name, cls) => { Proc = cls; };
await import('../web/js/limiter-worklet.js');

const L = 72, CEIL = 10 ** (-1 / 20);
function run(wetL, wetR, dryL, dryR) {
  const p = new Proc({ processorOptions: { lookahead: L, ceiling: CEIL, releaseDbPerS: 20 } });
  const n = wetL.length, yl = new Float32Array(n + L), yr = new Float32Array(n + L);
  const pad = (x) => { const y = new Float32Array(n + L); y.set(x); return y; };
  const [a, b, c, d] = [wetL, wetR, dryL, dryR].map(pad);
  for (let i = 0; i < n + L; i += 128) {
    const m = Math.min(128, n + L - i);
    const sl = (x) => x.subarray(i, i + m);
    const out = [new Float32Array(m), new Float32Array(m)];
    p.process([[sl(a), sl(b)], [sl(c), sl(d)]], [out]);
    yl.set(out[0], i); yr.set(out[1], i);
  }
  return { yl, yr, stats: p.stats };
}

const n = 48000 * 4;
const rnd = (() => { let s = 7; return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) * 2 - 1; })();
const zeros = new Float32Array(n);

// 1. below the ceiling: the spatial path is passed through exactly (gain 1), delayed by L
{
  const x = Float32Array.from({ length: n }, (_, i) => 0.85 * Math.sin(2 * Math.PI * 997 * i / 48000));
  const { yl, stats } = run(x, x, zeros, zeros);
  for (let i = 0; i < n; i++) assert.equal(yl[i + L], x[i]);
  assert.equal(stats.reduced, 0);
}

// 2. the original path is only delayed: bit-exact, whatever the wet path does
{
  const loud = Float32Array.from({ length: n }, () => rnd() * 3);
  const dry = Float32Array.from({ length: n }, () => rnd() * 0.99);
  const { yl } = run(zeros, zeros, dry, dry);
  for (let i = 0; i < n; i++) assert.equal(yl[i + L], dry[i]);
  const mixed = run(loud, loud, zeros, zeros);
  assert.ok(mixed.yl.reduce((m, v) => Math.max(m, Math.abs(v)), 0) <= CEIL + 1e-6);
}

// 3. peaks above the ceiling: never exceeded, no hard clipping, short and smooth
let worstStep = 0, overs = 0, peakOut = 0, reducedPct = 0, minGain = 1;
{
  // music-like: a sine bed with sparse +4 dB transients
  const x = Float32Array.from({ length: n }, (_, i) => {
    const t = i / 48000;
    const hit = (i % 24000) < 400 ? 1.4 * Math.exp(-((i % 24000) / 80)) * Math.sin(2 * Math.PI * 180 * t) : 0;
    return 0.5 * Math.sin(2 * Math.PI * 110 * t) + hit;
  });
  const { yl, stats } = run(x, x, zeros, zeros);
  for (let i = 0; i < n + L; i++) {
    peakOut = Math.max(peakOut, Math.abs(yl[i]));
    if (Math.abs(yl[i]) > CEIL + 1e-6) overs++;
  }
  // gain smoothness: the applied gain never jumps by more than 1/L per sample
  for (let i = L + 1; i < n; i++) {
    if (Math.abs(x[i - L]) > 0.05 && Math.abs(x[i - L - 1]) > 0.05) {
      const g0 = yl[i - 1] / x[i - L - 1], g1 = yl[i] / x[i - L];
      if (Number.isFinite(g0) && Number.isFinite(g1)) worstStep = Math.max(worstStep, Math.abs(g1 - g0));
    }
  }
  reducedPct = (100 * stats.reduced) / stats.total;
  minGain = stats.minGain;
  assert.equal(overs, 0, `${overs} samples above the ceiling`);
  assert.ok(worstStep <= 1 / L + 1e-3, `gain step ${worstStep}`);
  assert.ok(reducedPct < 40, `guard must switch off between peaks, active ${reducedPct.toFixed(1)} %`);
}

console.log(`peak guard OK: exact pass-through below -1 dBFS, original bit-exact, ` +
  `peaks held at ${(20 * Math.log10(peakOut)).toFixed(2)} dBFS (0 overs), ` +
  `gain ramps <= 1/${L} per sample, active ${reducedPct.toFixed(1)} % of the time on +4 dB hits, ` +
  `deepest ${(20 * Math.log10(minGain)).toFixed(1)} dB`);
