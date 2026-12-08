// Audio-thread processors of the film player.
//
// 'cinema-upmix'  stereo -> front L, front R, centre, ambience L, ambience R
//
//   A film's stereo track still carries its film structure: dialogue panned
//   to the middle, music and effects across the front, room tone and reverb
//   decorrelated between the channels. A short-time Fourier analysis tells
//   these apart in every time-frequency tile (Avendano & Jot, "A frequency-
//   domain approach to multichannel upmix", JAES 2004; Merimaa, Goodwin & Jot,
//   "Correlation-based ambience extraction from stereo recordings", AES 2007):
//
//   - ambience: the signal model L = a S + A_L, R = b S + A_R with uncorrelated
//     ambience of equal power s2 in both channels (smoothed over ~30 ms) gives
//     (<|L|^2> - s2)(<|R|^2> - s2) = |<L R*>|^2; its smaller root is the
//     ambient power -> surrounds, the rest is "primary" (direct sound). Unlike
//     plain coherence this keeps a source panned hard to one side direct.
//   - similarity psi = 2|<L R*>| / (<|L|^2> + <|R|^2>), 1 for a source panned
//     to the middle and in phase: the centre mask, a Gaussian around psi = 1,
//     moves such sources (dialogue) to the centre loudspeaker
//
//   Masks are power-complementary, so nothing is lost or added: at any
//   instant L^2 + R^2 = Lf^2 + Rf^2 + C^2 + As^2 (within window overlap).
//   Below 120 Hz nothing is moved (no direction down there, and the bass keeps
//   its exact phase); above 8 kHz the centre mask fades out.
//   Frame 1024, hop 256 (21 ms latency), sqrt-Hann analysis and synthesis.
//
// 'channel-probe' reports how many channels the media really delivers.

const N = 1024, HOP = 256, NB = N / 2 + 1;

// ---------------------------------------------------------------- FFT (radix 2, in place)
const LOG = Math.log2(N);
const REV = new Uint16Array(N);
for (let i = 0; i < N; i++) {
  let r = 0;
  for (let b = 0; b < LOG; b++) r |= ((i >> b) & 1) << (LOG - 1 - b);
  REV[i] = r;
}
const COS = new Float64Array(N / 2), SIN = new Float64Array(N / 2);
for (let i = 0; i < N / 2; i++) { COS[i] = Math.cos(2 * Math.PI * i / N); SIN[i] = Math.sin(2 * Math.PI * i / N); }

function fft(re, im, inverse) {
  for (let i = 0; i < N; i++) {
    const j = REV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  const sg = inverse ? 1 : -1;
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let s = 0; s < N; s += size) {
      for (let k = 0, w = 0; k < half; k++, w += step) {
        const c = COS[w], d = sg * SIN[w];
        const a = s + k, b = a + half;
        const xr = re[b] * c - im[b] * d, xi = re[b] * d + im[b] * c;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

const WIN = new Float64Array(N);   // sqrt-Hann (periodic); analysis x synthesis = Hann, sums to 2 at N/4 hop
for (let i = 0; i < N; i++) WIN[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
const OLA = 0.5;

class CinemaUpmix extends AudioWorkletProcessor {
  constructor() {
    super();
    const fs = sampleRate;
    this.inL = new Float64Array(N); this.inR = new Float64Array(N);
    this.out = Array.from({ length: 5 }, () => new Float64Array(N));   // overlap-add accumulators
    this.fill = 0;                                                     // new samples since the last frame
    this.rd = 0;                                                       // read position in the finished hop
    this.ready = Array.from({ length: 5 }, () => new Float64Array(HOP));
    this.pll = new Float64Array(NB); this.prr = new Float64Array(NB);
    this.plrRe = new Float64Array(NB); this.plrIm = new Float64Array(NB);
    this.a = Math.exp(-HOP / (0.03 * fs));                             // ~30 ms smoothing
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.o1r = new Float64Array(N); this.o1i = new Float64Array(N);
    this.o2r = new Float64Array(N); this.o2i = new Float64Array(N);
    this.o3r = new Float64Array(N); this.o3i = new Float64Array(N);
    const binHz = fs / N;
    this.lo = Math.ceil(120 / binHz);                                  // below: untouched
    this.cHi = Math.floor(8000 / binHz);                               // centre mask fades out above
    this.centreWidth = 0.18;                                           // Gaussian width of the centre mask in psi
    this.port.onmessage = (e) => { if (e.data && e.data.centreWidth) this.centreWidth = e.data.centreWidth; };
  }

  #frame() {
    const { re, im, inL, inR } = this;
    // both real channels in one complex FFT: z = L + iR
    for (let i = 0; i < N; i++) { re[i] = inL[i] * WIN[i]; im[i] = inR[i] * WIN[i]; }
    fft(re, im, false);
    const { o1r, o1i, o2r, o2i, o3r, o3i } = this;
    o1r.fill(0); o1i.fill(0); o2r.fill(0); o2i.fill(0); o3r.fill(0); o3i.fill(0);
    const a = this.a, b = 1 - a, sig2 = 2 * this.centreWidth * this.centreWidth;
    for (let k = 0; k < NB; k++) {
      const kn = (N - k) & (N - 1);
      // unpack L(k), R(k) from Z(k) and Z*(N-k)
      const Lr = 0.5 * (re[k] + re[kn]), Li = 0.5 * (im[k] - im[kn]);
      const Rr = 0.5 * (im[k] + im[kn]), Ri = -0.5 * (re[k] - re[kn]);
      const ll = Lr * Lr + Li * Li, rr = Rr * Rr + Ri * Ri;
      const xr = Lr * Rr + Li * Ri, xi = Li * Rr - Lr * Ri;        // L R*
      this.pll[k] = a * this.pll[k] + b * ll;
      this.prr[k] = a * this.prr[k] + b * rr;
      this.plrRe[k] = a * this.plrRe[k] + b * xr;
      this.plrIm[k] = a * this.plrIm[k] + b * xi;
      let fL_r = Lr, fL_i = Li, fR_r = Rr, fR_i = Ri, c_r = 0, c_i = 0, aL_r = 0, aL_i = 0, aR_r = 0, aR_i = 0;
      if (k >= this.lo) {
        const pl = this.pll[k], pr = this.prr[k], cross = Math.hypot(this.plrRe[k], this.plrIm[k]);
        const e = pl + pr + 1e-20;
        const psi = 2 * cross / e;
        // ambient power s2: the uncorrelated part, equally loud in both channels
        // (L = a S + A_L, R = b S + A_R): (pl - s2)(pr - s2) = cross^2, smaller root.
        // A source panned hard to one side has pr ~ 0 -> s2 ~ 0: direct, not ambience
        // (plain coherence would call it uncorrelated).
        const s2 = Math.max(0, 0.5 * (pl + pr - Math.sqrt((pl - pr) ** 2 + 4 * cross * cross)));
        const aL = Math.min(1, s2 / (pl + 1e-30)), aR = Math.min(1, s2 / (pr + 1e-30));
        const gpL = Math.sqrt(1 - aL), gaL = Math.sqrt(aL), gpR = Math.sqrt(1 - aR), gaR = Math.sqrt(aR);
        let mc = this.plrRe[k] > 0 ? Math.exp(-((1 - psi) ** 2) / sig2) : 0;
        if (k > this.cHi) mc *= Math.max(0, 1 - (k - this.cHi) / (this.cHi * 0.5));
        // primary part: centre takes mc of the mid, the sides keep the rest (power-complementary)
        const pLr = gpL * Lr, pLi = gpL * Li, pRr = gpR * Rr, pRi = gpR * Ri;
        c_r = mc * (pLr + pRr) * Math.SQRT1_2; c_i = mc * (pLi + pRi) * Math.SQRT1_2;
        const keep = Math.sqrt(Math.max(0, 1 - mc * mc));
        fL_r = keep * pLr; fL_i = keep * pLi; fR_r = keep * pRr; fR_i = keep * pRi;
        aL_r = gaL * Lr; aL_i = gaL * Li; aR_r = gaR * Rr; aR_i = gaR * Ri;
      }
      // pack pairs of real outputs into complex spectra: (fL + i fR), (C + i aL), (aR + i 0)
      this.#put(o1r, o1i, k, kn, fL_r, fL_i, fR_r, fR_i);
      this.#put(o2r, o2i, k, kn, c_r, c_i, aL_r, aL_i);
      this.#put(o3r, o3i, k, kn, aR_r, aR_i, 0, 0);
    }
    fft(o1r, o1i, true); fft(o2r, o2i, true); fft(o3r, o3i, true);
    const outs = [[o1r, 0], [o1i, 1], [o2r, 2], [o2i, 3], [o3r, 4]];
    const g = OLA / N;
    for (const [src, ch] of outs) {
      const acc = this.out[ch];
      for (let i = 0; i < N; i++) acc[i] += src[i] * WIN[i] * g;
      // the first HOP samples are complete now
      const dst = this.ready[ch];
      for (let i = 0; i < HOP; i++) dst[i] = acc[i];
      acc.copyWithin(0, HOP);
      acc.fill(0, N - HOP);
    }
  }

  // spectrum of x + i y from the half spectra X(k), Y(k) of two real signals
  #put(or, oi, k, kn, xr, xi, yr, yi) {
    // Z(k) = X(k) + i Y(k);  Z(N-k) = conj(X(k)) + i conj(Y(k))
    or[k] = xr - yi; oi[k] = xi + yr;
    if (kn !== k) { or[kn] = xr + yi; oi[kn] = -xi + yr; }
  }

  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    const l = inp[0], r = inp[1] || inp[0];
    const n = out[0].length;
    for (let i = 0; i < n; i++) {
      const p = N - HOP + this.fill;
      this.inL[p] = l ? l[i] : 0;
      this.inR[p] = r ? r[i] : 0;
      for (let c = 0; c < 5; c++) out[c][i] = this.ready[c][this.rd];
      this.rd++;
      if (++this.fill === HOP) {
        this.#frame();
        this.inL.copyWithin(0, HOP); this.inR.copyWithin(0, HOP);
        this.fill = 0;
        this.rd = 0;
      }
    }
    return true;
  }
}
registerProcessor('cinema-upmix', CinemaUpmix);

// reports the number of channels the media element really delivers
class ChannelProbe extends AudioWorkletProcessor {
  constructor() {
    super();
    this.last = -1;
    this.energy = new Float64Array(8);
    this.frames = 0;
  }

  process(inputs) {
    const inp = inputs[0];
    const n = inp.length;
    if (n !== this.last) { this.last = n; this.port.postMessage({ channels: n }); }
    // and, once a second, which channels carry signal
    for (let c = 0; c < Math.min(n, 8); c++) { let e = 0; for (const v of inp[c]) e += v * v; this.energy[c] += e; }
    this.frames += 128;
    if (this.frames >= sampleRate) {
      this.port.postMessage({ channels: n, rms: Array.from(this.energy.slice(0, n), (e) => Math.sqrt(e / this.frames)) });
      this.energy.fill(0);
      this.frames = 0;
    }
    return true;
  }
}
registerProcessor('channel-probe', ChannelProbe);
