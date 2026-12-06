// Spatial playback engine.
//
// The song is never analysed. A pre-built, true-stereo binaural room response
// (see tools/build_profiles.py) is laid over it by convolution:
//
//   <audio> ─► input (forced stereo) ─┬─► split ─┬─► near[yaw]  direct ─► w(yaw) ─► direct ─┐
//                                    │          ├─► near[yaw]  early  ─► w(yaw) ─► space ──┤
//                                    │          └─► tail (shared)    ──────────► space ──┴► comp ─► wet ─┐
//                                    └────────────────────────────────────────────────────► dry ───────┴► out
//
// `near` holds the direction-dependent part (direct sound, early reflections,
// envelopment) pre-rendered for head orientations -60..+60 deg. Head tracking
// only cross-fades between the two nearest orientations; the tail is diffuse
// and shared. No compressor, limiter or level-dependent gain anywhere: every
// gain is static, so the dynamics of the original are untouched. `comp` is a
// fixed loudness match from the manifest, so A/B comparison is fair.
import { parseWavF32 } from './wav.js';

const SUPPORTED = [44100, 48000];
const FADE = 0.025;      // s, click-free switching
const YAW_TC = 0.03;     // s, smoothing of head-orientation cross-fades

export class SpatialEngine {
  constructor(audioEl) {
    this.audio = audioEl;
    this.ctx = null;
    this.manifest = null;
    this.amount = 1.0;
    this.spatial = true;
    this.yaw = 0;
    this.ready = null;
  }

  init() {
    if (!this.ready) this.ready = this.#build();
    return this.ready;
  }

  async #build() {
    let ctx = new AudioContext({ latencyHint: 'playback' });
    if (!SUPPORTED.includes(ctx.sampleRate)) {
      await ctx.close();
      ctx = new AudioContext({ latencyHint: 'playback', sampleRate: 48000 });
    }
    this.ctx = ctx;
    const fs = ctx.sampleRate;

    this.manifest = await (await fetch('profiles/manifest.json', { cache: 'no-cache' })).json();
    const files = this.manifest.files[String(fs)];
    const [nearBuf, tailBuf] = await Promise.all(
      [files.near, files.tail].map((f) => fetch(`profiles/${f}`).then((r) => r.arrayBuffer())));
    const near = parseWavF32(nearBuf), tail = parseWavF32(tailBuf);
    if (near.sampleRate !== fs || tail.sampleRate !== fs) throw new Error('profile sample-rate mismatch');

    const conv = (earL, earR) => {
      const b = new AudioBuffer({ numberOfChannels: 2, length: earL.length, sampleRate: fs });
      b.copyToChannel(earL, 0);
      b.copyToChannel(earR, 1);
      const c = new ConvolverNode(ctx, { disableNormalization: true });
      c.buffer = b;
      return c;
    };

    this.source = new MediaElementAudioSourceNode(ctx, { mediaElement: this.audio });
    this.input = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
    const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
    this.direct = new GainNode(ctx, { gain: 1 });
    this.space = new GainNode(ctx, { gain: this.amount });
    this.comp = new GainNode(ctx, { gain: this.#compFor(this.amount) });
    this.wet = new GainNode(ctx, { gain: this.spatial ? 1 : 0 });
    this.dry = new GainNode(ctx, { gain: this.spatial ? 0 : 1 });
    this.out = new GainNode(ctx, { gain: 1 });

    this.source.connect(this.input);
    this.input.connect(split);
    this.input.connect(this.dry);

    // orientation-dependent part, one set per pre-rendered head yaw
    this.yaws = this.manifest.yaws;
    const w0 = this.#weights(this.yaw);
    this.sets = this.yaws.map((yaw, k) => {
      const ch = near.channels.slice(k * 8, k * 8 + 8);
      const gain = new GainNode(ctx, { gain: w0[k] });
      const gainE = new GainNode(ctx, { gain: w0[k] });
      const nodes = [conv(ch[0], ch[1]), conv(ch[2], ch[3]), conv(ch[4], ch[5]), conv(ch[6], ch[7])];
      nodes[0].connect(gain); nodes[1].connect(gain);
      nodes[2].connect(gainE); nodes[3].connect(gainE);
      gain.connect(this.direct);
      gainE.connect(this.space);
      return { yaw, gain, gainE, nodes, live: false };
    });
    this.split = split;
    this.#route(w0);

    // shared diffuse tail
    const [t0, t1, t2, t3] = tail.channels;
    const cTL = conv(t0, t1), cTR = conv(t2, t3);
    split.connect(cTL, 0);
    split.connect(cTR, 1);
    cTL.connect(this.space);
    cTR.connect(this.space);

    this.direct.connect(this.comp);
    this.space.connect(this.comp);
    this.comp.connect(this.wet);
    this.wet.connect(this.out);
    this.dry.connect(this.out);
    this.out.connect(ctx.destination);

    return { sampleRate: fs, layout: this.manifest.layout, yaws: this.yaws };
  }

  // linear cross-fade weights between the two nearest pre-rendered yaws
  #weights(yaw) {
    const ys = this.yaws || this.manifest.yaws;
    const y = Math.min(Math.max(yaw, ys[0]), ys[ys.length - 1]);
    const w = ys.map(() => 0);
    let i = 0;
    while (i < ys.length - 2 && y > ys[i + 1]) i++;
    const t = (y - ys[i]) / (ys[i + 1] - ys[i]);
    w[i] = 1 - t;
    w[i + 1] = t;
    return w;
  }

  // Only orientations in use (and their neighbours) receive signal, so the
  // browser runs a handful of convolvers instead of all of them.
  #route(w) {
    const want = new Set();
    w.forEach((v, k) => { if (v > 0) [k - 1, k, k + 1].forEach((j) => want.add(j)); });
    this.sets.forEach((s, k) => {
      if (want.has(k) && !s.live) {
        this.split.connect(s.nodes[0], 0); this.split.connect(s.nodes[2], 0);
        this.split.connect(s.nodes[1], 1); this.split.connect(s.nodes[3], 1);
        s.live = true;
        clearTimeout(s.off);
      } else if (!want.has(k) && s.live && !s.off) {
        // disconnect once its gain has faded out and the 0.3 s response has rung down
        s.off = setTimeout(() => {
          s.off = null;
          if (this.sets[k].gain.gain.value > 1e-4) return;
          for (const [node, ch] of [[s.nodes[0], 0], [s.nodes[2], 0], [s.nodes[1], 1], [s.nodes[3], 1]]) {
            try { this.split.disconnect(node, ch); } catch { /* already gone */ }
          }
          s.live = false;
        }, 800);
      } else if (want.has(k) && s.off) {
        clearTimeout(s.off);
        s.off = null;
      }
    });
  }

  // static loudness match from the manifest table (energy vs. amount)
  #compFor(a) {
    const table = this.manifest.loudness[String(this.ctx.sampleRate)];
    const keys = Object.keys(table).map(Number).sort((x, y) => x - y);
    const x = Math.min(Math.max(a, keys[0]), keys[keys.length - 1]);
    let i = 0;
    while (i < keys.length - 2 && x > keys[i + 1]) i++;
    const k0 = keys[i], k1 = keys[i + 1];
    const t = (x - k0) / (k1 - k0);
    const e = table[k0.toFixed(2)] * (1 - t) + table[k1.toFixed(2)] * t;
    return 1 / Math.sqrt(e);
  }

  async resume() {
    await this.init();
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  setAmount(a) {
    this.amount = a;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.space.gain.setTargetAtTime(a, t, FADE);
    this.comp.gain.setTargetAtTime(this.#compFor(a), t, FADE);
  }

  setSpatial(on) {
    this.spatial = on;
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.wet.gain.setTargetAtTime(on ? 1 : 0, t, FADE);
    this.dry.gain.setTargetAtTime(on ? 0 : 1, t, FADE);
  }

  /** Head orientation in degrees, + = turned left. The stage stays fixed in the room. */
  setYaw(deg) {
    this.yaw = deg;
    if (!this.sets) return;
    const w = this.#weights(deg);
    this.#route(w);
    const t = this.ctx.currentTime;
    this.sets.forEach((s, k) => {
      s.gain.gain.setTargetAtTime(w[k], t, YAW_TC);
      s.gainE.gain.setTargetAtTime(w[k], t, YAW_TC);
    });
  }
}
