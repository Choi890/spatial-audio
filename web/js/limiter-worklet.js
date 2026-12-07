// Output stage, on the audio thread.
//
// input 0: the spatial (wet) signal  -> peak safety limiter
// input 1: the original (dry) signal -> the same delay, nothing else
//
// Transport gate: 'hold' shuts the output at once (the main thread has
// already faded it out), 'open' brings it back with a short raised-cosine
// ramp. A media element does not start, resume or jump cleanly: for the
// first output callbacks after play() or a seek it delivers fragments with
// hard edges between them. The output stays shut until that has passed.
// Never held longer than `gateTimeout`. Open, the gate is exactly 1.
//
// The limiter is a guard, not a dynamics processor: its gain is exactly 1
// unless a sample would exceed the ceiling. Filtering a loud, brick-wall
// limited master through a room and HRTFs can bring back peaks that the
// mastering limiter had shaved off; without this guard they would clip in
// the browser or the OS. Lookahead lets the gain come down smoothly *before*
// such a peak instead of clipping it, then it recovers slowly.
//
// Gain path (per sample n, L = lookahead):
//   req[n]  = min(1, ceiling / max|x_l, x_r|)          (stereo-linked)
//   hold[n] = min(req[n-L .. n])                        sliding minimum
//   rel[n]  = min(hold[n], rel[n-1] * k)               instant down, then up at
//             a fixed rate in dB/s until it is exactly 1 again (off)
//   g[n]    = mean(rel[n-L+1 .. n])                      smooth attack ramp
//   y[n]    = x[n-L] * g[n]
// Every rel in that mean has a hold window containing the peak, so the gain
// at the peak is never above what it needs: no overs, no hard clipping.
class SpatialOut extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions || {};
    const L = (this.L = Math.max(1, o.lookahead | 0));
    this.ceiling = o.ceiling || 10 ** (-1 / 20);
    this.k = 10 ** ((o.releaseDbPerS || 20) / 20 / sampleRate);   // per-sample recovery factor
    this.dl = new Float32Array(L); this.dr = new Float32Array(L);     // wet delay
    this.ol = new Float32Array(L); this.or = new Float32Array(L);     // dry delay
    this.pos = 0;
    // sliding minimum: monotonic deque of (index, value)
    this.qi = new Float64Array(L + 2); this.qv = new Float64Array(L + 2);
    this.qh = 0; this.qt = 0; this.n = 0;
    this.rel = 1;
    this.box = new Float64Array(L).fill(1); this.sum = L; this.ones = L;
    this.stats = { reduced: 0, minGain: 1, total: 0 };
    // transport gate: 0 open, 1 held shut, 2 ramping up
    this.gs = 0; this.gate = 1; this.waited = 0; this.ramp = 0;
    this.R = Math.round((o.gateRamp || 0.012) * sampleRate);
    this.T = Math.round((o.gateTimeout || 1.5) * sampleRate);
    this.port.onmessage = (e) => {
      if (e.data === 'stats') this.port.postMessage({ stats: { ...this.stats } });
      else if (e.data === 'hold') {
        this.gs = 1; this.gate = 0; this.waited = 0;
        this.port.postMessage({ held: true });
      } else if (e.data === 'open' && this.gs === 1) {
        this.gs = 2; this.ramp = 0;
      }
    };
  }

  process(inputs, outputs) {
    const wet = inputs[0], dry = inputs[1], out = outputs[0];
    const wl = wet[0], wr = wet[1] || wet[0], xl = dry[0], xr = dry[1] || dry[0];
    const yl = out[0], yr = out[1] || out[0];
    const frames = yl.length;
    const { L, ceiling, k, qi, qv, box } = this;
    const cap = L + 2;
    for (let i = 0; i < frames; i++) {
      const sl = wl ? wl[i] : 0, sr = wr ? wr[i] : 0;
      const peak = Math.max(Math.abs(sl), Math.abs(sr));
      const req = peak > ceiling ? ceiling / peak : 1;

      // push req into the deque (drop larger values from the back)
      const n = this.n++;
      while (this.qt !== this.qh && qv[(this.qt - 1 + cap) % cap] >= req) this.qt = (this.qt - 1 + cap) % cap;
      qi[this.qt] = n; qv[this.qt] = req; this.qt = (this.qt + 1) % cap;
      while (qi[this.qh] < n - L) this.qh = (this.qh + 1) % cap;
      const hold = qv[this.qh];

      const up = this.rel * k;
      const rel = (this.rel = hold < up ? hold : (up >= 1 ? 1 : up));

      // moving average of the last L rel values
      const p = this.pos;
      const old = box[p];
      if (old === 1) this.ones--;
      if (rel === 1) this.ones++;
      this.sum += rel - old;
      box[p] = rel;
      const g = this.ones === L ? 1 : this.sum / L;

      // delayed signals out
      const dwl = this.dl[p], dwr = this.dr[p], dxl = this.ol[p], dxr = this.or[p];
      this.dl[p] = sl; this.dr[p] = sr;
      this.ol[p] = xl ? xl[i] : 0; this.or[p] = xr ? xr[i] : 0;
      this.pos = p + 1 === L ? 0 : p + 1;
      const gate = this.gs === 0 ? 1 : this.#gateStep();
      yl[i] = (dwl * g + dxl) * gate;
      if (yr !== yl) yr[i] = (dwr * g + dxr) * gate;

      if (g < 1) { this.stats.reduced++; if (g < this.stats.minGain) this.stats.minGain = g; }
    }
    this.stats.total += frames;
    return true;
  }

  #gateStep() {
    if (this.gs === 1 && ++this.waited >= this.T) { this.gs = 2; this.ramp = 0; }
    if (this.gs === 2) {
      if (++this.ramp >= this.R) { this.gs = 0; this.gate = 1; }
      else this.gate = 0.5 - 0.5 * Math.cos(Math.PI * this.ramp / this.R);
    }
    return this.gate;
  }
}

registerProcessor('spatial-out', SpatialOut);
