// Spatial playback engine.
//
// The song is never analysed. A pre-built, true-stereo binaural room response
// (see tools/build_profiles.py) is laid over it by convolution:
//
//   <audio> ─► input (forced stereo) ─┬─► split ─┬─► slot[0..7] direct ─► w ─► direct ─┐
//                                    │          ├─► slot[0..7] early  ─► w ─► space ──┤
//                                    │          └─► tail (shared) ──────────► space ──┴► comp ─► wet ─┐
//                                    └───────────────────────────────────────────────────────► dry ───┴► out
//
// The direction-dependent part (direct sound, early reflections, envelopment;
// 80 ms) is pre-rendered for head orientations -90..+90 deg on a 5 deg grid.
// A fixed pool of 8 always-connected convolver slots holds the orientations
// around the current one; head tracking only changes slot gains (a cross-fade
// between the two nearest orientations) and, ahead of time, swaps the
// response of a slot that is silent. The audio graph is never re-wired while
// playing, so head movement cannot cause dropouts. The tail is diffuse and
// shared. No compressor, limiter or level-dependent gain anywhere: every
// gain is static, so the dynamics of the original are untouched. `comp` is a
// fixed loudness match from the manifest, so A/B comparison is fair.
import { parseWavF32 } from './wav.js';

const SUPPORTED = [44100, 48000];
const FADE = 0.025;      // s, click-free switching
const YAW_TC = 0.015;    // s, smoothing of head-orientation cross-fades
const SLOTS = 8;         // always-connected orientation slots (no re-wiring while playing)
const SWAP_AFTER = 0.1;  // s a slot must be silent before its response is swapped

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

    // orientation-dependent part: responses for every pre-rendered yaw...
    this.yaws = this.manifest.yaws;
    const stereo = (l, r) => {
      const b = new AudioBuffer({ numberOfChannels: 2, length: l.length, sampleRate: fs });
      b.copyToChannel(l, 0);
      b.copyToChannel(r, 1);
      return b;
    };
    this.bufs = this.yaws.map((_, k) => {
      const ch = near.channels.slice(k * 8, k * 8 + 8);
      return [stereo(ch[0], ch[1]), stereo(ch[2], ch[3]), stereo(ch[4], ch[5]), stereo(ch[6], ch[7])];
    });
    // ...and a fixed pool of always-connected slots that play some of them
    this.slots = Array.from({ length: SLOTS }, () => {
      const gain = new GainNode(ctx, { gain: 0 });
      const gainE = new GainNode(ctx, { gain: 0 });
      const nodes = [0, 1, 2, 3].map(() => new ConvolverNode(ctx, { disableNormalization: true }));
      split.connect(nodes[0], 0); split.connect(nodes[2], 0);
      split.connect(nodes[1], 1); split.connect(nodes[3], 1);
      nodes[0].connect(gain); nodes[1].connect(gain);
      nodes[2].connect(gainE); nodes[3].connect(gainE);
      gain.connect(this.direct);
      gainE.connect(this.space);
      return { gain, gainE, nodes, set: -1, target: 0, silentSince: 0, readyAt: 0 };
    });
    this.nearLen = near.channels[0].length / fs;
    this.#update(this.yaw, true);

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

  // index of the lower grid orientation of the pair that brackets `yaw`
  #pair(yaw) {
    const ys = this.yaws;
    const y = Math.min(Math.max(yaw, ys[0]), ys[ys.length - 1]);
    let i = 0;
    while (i < ys.length - 2 && y > ys[i + 1]) i++;
    return { i, t: (y - ys[i]) / (ys[i + 1] - ys[i]) };
  }

  #load(slot, set, now, initial) {
    slot.set = set;
    this.bufs[set].forEach((b, j) => { slot.nodes[j].buffer = b; });
    // a freshly loaded convolver has no input history; it may only be heard
    // once a full response length of signal has passed through it
    slot.readyAt = initial ? 0 : now + this.nearLen + 0.02;
  }

  // Keep the orientations around the head in the slots, then set the gains.
  #update(yaw, initial = false) {
    // with no signal flowing (paused / suspended) nothing can be heard, so
    // responses may be swapped and gains set instantly
    initial = initial || this.ctx.state !== 'running' || this.audio.paused;
    const now = this.ctx.currentTime;
    const n = this.yaws.length;
    const { i, t } = this.#pair(yaw);
    // wanted window, nearest first: i, i+1, i-1, i+2, i-2, i+3, ...
    const want = [i, i + 1];
    for (let d = 1; want.length < SLOTS; d++) { want.push(i - d, i + 1 + d); }
    const wanted = want.filter((k) => k >= 0 && k < n).slice(0, SLOTS);
    const slotOf = new Map(this.slots.filter((s) => s.set >= 0).map((s) => [s.set, s]));

    for (const k of wanted) {
      if (slotOf.has(k)) continue;
      // a slot is reusable when its set is no longer wanted and it has been
      // silent long enough (gain fully decayed), so swapping its response is inaudible
      const free = this.slots.find((s) => !wanted.includes(s.set) && s.target === 0
        && (initial || s.set < 0 || now - s.silentSince > SWAP_AFTER));
      if (!free) break;
      this.#load(free, k, now, initial);
      slotOf.set(k, free);
    }

    // cross-fade weights for the bracketing pair; if that orientation is not
    // loaded and warmed up yet (very fast turn), its weight goes to the nearest
    // ready orientation, so nothing is ever heard without full signal history
    const targets = new Map();
    const ready = [...slotOf].filter(([, s]) => s.readyAt <= now || s.target > 0);
    const give = (k, w) => {
      if (w <= 0) return;
      let best = null, dmin = Infinity;
      for (const [set, s] of ready) { const d = Math.abs(set - k); if (d < dmin) { dmin = d; best = s; } }
      if (best) targets.set(best, (targets.get(best) || 0) + w);
    };
    give(i, 1 - t);
    give(i + 1, t);

    // if the wanted orientations are not all loaded and warm yet, come back
    // by ourselves: the head may already be still and send no more updates
    clearTimeout(this.retry);
    const settled = [i, i + 1].every((k) => k >= n || (slotOf.has(k) && slotOf.get(k).readyAt <= now));
    if (!settled) this.retry = setTimeout(() => this.#update(this.yaw), 30);

    for (const s of this.slots) {
      const w = targets.get(s) || 0;
      if (Math.abs(w - s.target) < 1e-6) continue;
      if (w === 0) s.silentSince = now;
      s.target = w;
      if (initial) {
        for (const g of [s.gain.gain, s.gainE.gain]) { g.cancelScheduledValues(0); g.value = w; }
        continue;
      }
      s.gain.gain.setTargetAtTime(w, now, YAW_TC);
      s.gainE.gain.setTargetAtTime(w, now, YAW_TC);
    }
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
    if (this.slots) this.#update(deg);
  }
}
