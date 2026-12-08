// Film spatial audio engine (video player).
//
// A film soundtrack is a mix for a room of loudspeakers. Each of its channels
// is played from its own virtual loudspeaker in a treated home-cinema room
// (pre-rendered, see tools/build_cinema.py), the way Apple's spatial audio
// renders 5.1 / 7.1 / Atmos beds and the Dolby Atmos headphone renderer
// renders a 7.1.4 bed:
//
//   <video> ─► split ─► route ─┬─► bed L R C(dialogue) Lss Rss Lrs Rrs Ltf Rtf Ltr Rtr
//                              │     ├─► slot[0..3]: one convolver per loudspeaker ─► w ─► wet
//                              │     └─► sends ─► room tail (shared) ───────────────────► wet
//                              ├─► LFE ─► LR4 120 Hz, +10 dB ─► both ears ───────────────► wet
//                              └─► Lo/Ro downmix (ITU-R BS.775) ─────────────────────► dry
//   wet / dry ─► night mode (optional) ─► peak guard + transport gate ─► out
//
//   stereo:    'cinema-upmix' (cinema-worklet.js) splits dialogue (centre),
//              front and ambience (surrounds, a little to the heights) first
//   5.1:       surrounds (+-110 deg) panned between the side and rear pairs
//   7.1:       side and rear surrounds on their own loudspeakers
//   dialogue:  optional enhancement on the centre: level and presence
//   head:      orientations -45..+45 deg; with head tracking the sound stays
//              anchored to the screen (Apple's "dynamic head tracking")
//
// The audio context runs at 48 kHz (film audio is 48 kHz; the profiles are
// built for it). Added latency: output buffer 40 ms (+21 ms for stereo
// upmix): the audio is at most ~65 ms late, below the 125 ms at which late
// sound becomes noticeable (ITU-R BT.1359).
import { parseWavF32 } from './wav.js';
import { SlotPool, YAW_TC } from './slots.js';
import { MediaTransport } from './transport.js';

const FS = 48000;
const LATENCY = 0.04;
const SLOTS = 4;
const FADE = 0.025;
const LOOKAHEAD = 0.0015;
const CEILING = 10 ** (-1 / 20);
const RELEASE = 20;
const LFE_GAIN = 10 ** (10 / 20);              // +10 dB in-band, the film convention
const SPK = ['L', 'R', 'C', 'Lss', 'Rss', 'Lrs', 'Rrs', 'Ltf', 'Rtf', 'Ltr', 'Rtr'];
const S = Object.fromEntries(SPK.map((id, k) => [id, k]));
// a +-110 deg surround between side (+-90) and rear (+-135): constant-power pan
const SIDE110 = Math.cos(40 / 180 * Math.PI), REAR110 = Math.sin(40 / 180 * Math.PI);
const H = Math.SQRT1_2;
// dialogue enhancement: centre level, presence boost at 2.8 kHz (dB)
export const DIALOG = { off: [0, 0], on: [4, 2.5], strong: [8, 4] };

// input channel layouts as Chrome delivers them (WAVE order: FL FR FC LFE BL BR SL SR;
// for 5.1 the surrounds are channels 4 and 5, side or back)
// route: [input, bed id or 'LFE', gain];  down: [input, to left ear, to right ear]
const LAYOUTS = {
  1: { name: '모노', route: [[0, 'C', 1]], down: [[0, H, H]] },
  2: { name: '스테레오', upmix: true, route: [], down: [[0, 1, 0], [1, 0, 1]] },
  3: { name: '3.0', route: [[0, 'L', 1], [1, 'R', 1], [2, 'C', 1]], down: [[0, 1, 0], [1, 0, 1], [2, H, H]] },
  4: {
    name: '4.0', route: [[0, 'L', 1], [1, 'R', 1], [2, 'Lss', 0.5], [2, 'Lrs', 0.866], [3, 'Rss', 0.5], [3, 'Rrs', 0.866]],
    down: [[0, 1, 0], [1, 0, 1], [2, H, 0], [3, 0, H]],
  },
  5: {
    name: '5.0', route: [[0, 'L', 1], [1, 'R', 1], [2, 'C', 1],
      [3, 'Lss', SIDE110], [3, 'Lrs', REAR110], [4, 'Rss', SIDE110], [4, 'Rrs', REAR110]],
    down: [[0, 1, 0], [1, 0, 1], [2, H, H], [3, H, 0], [4, 0, H]],
  },
  6: {
    name: '5.1', route: [[0, 'L', 1], [1, 'R', 1], [2, 'C', 1], [3, 'LFE', 1],
      [4, 'Lss', SIDE110], [4, 'Lrs', REAR110], [5, 'Rss', SIDE110], [5, 'Rrs', REAR110]],
    down: [[0, 1, 0], [1, 0, 1], [2, H, H], [4, H, 0], [5, 0, H]],
  },
  7: {
    name: '6.1', route: [[0, 'L', 1], [1, 'R', 1], [2, 'C', 1], [3, 'LFE', 1],
      [4, 'Lrs', H], [4, 'Rrs', H], [5, 'Lss', 1], [6, 'Rss', 1]],
    down: [[0, 1, 0], [1, 0, 1], [2, H, H], [4, 0.5, 0.5], [5, H, 0], [6, 0, H]],
  },
  8: {
    name: '7.1', route: [[0, 'L', 1], [1, 'R', 1], [2, 'C', 1], [3, 'LFE', 1],
      [4, 'Lrs', 1], [5, 'Rrs', 1], [6, 'Lss', 1], [7, 'Rss', 1]],
    down: [[0, 1, 0], [1, 0, 1], [2, H, H], [4, H, 0], [5, 0, H], [6, H, 0], [7, 0, H]],
  },
};
// stereo upmix outputs: 0 front L, 1 front R, 2 centre, 3 ambience L, 4 ambience R
// ambience: [output, bed, gain, delay s]; delays keep the image at the screen
// (precedence) and decorrelate the surround copies; sum of squared gains = 1
const AMBIENCE = [
  [3, 'Lss', 0.75, 0.012], [3, 'Lrs', 0.55, 0.019], [3, 'Ltf', 0.3, 0.008], [3, 'Ltr', 0.25, 0.023],
  [4, 'Rss', 0.75, 0.013], [4, 'Rrs', 0.55, 0.021], [4, 'Rtf', 0.3, 0.009], [4, 'Rtr', 0.25, 0.025],
];

export class CinemaEngine extends MediaTransport {
  constructor(video) {
    super(video);
    this.spatial = true;
    this.room = 1.0;          // amount of room (tail send), 0..1.5
    this.dialog = 'off';
    this.night = false;
    this.yaw = 0;
    this.hrtfId = null;
    this.channels = 0;
    this.ready = null;
    this.onLayout = null;     // (info) => void when the input layout changes
  }

  init() {
    if (!this.ready) this.ready = this.#build();
    return this.ready;
  }

  #silent() {
    if (!this.ctx || this.ctx.state !== 'running') return true;
    if (!this.audio.paused) return false;
    return this.ctx.currentTime - this.pausedAt > (this.manifest.tail_s || 0.6) + 0.1;
  }

  async #build() {
    const ctx = new AudioContext({ latencyHint: LATENCY, sampleRate: FS });
    this.ctx = ctx;
    this.manifest = await (await fetch('profiles/cinema/manifest.json', { cache: 'no-cache' })).json();
    this.yaws = this.manifest.yaws;
    this.set = await this.#fetchSet(this.#entry(this.hrtfId));
    await ctx.audioWorklet.addModule(new URL('./cinema-worklet.js', import.meta.url));

    this.source = new MediaElementAudioSourceNode(ctx, { mediaElement: this.audio });
    this.input = new GainNode(ctx, { channelCount: 8, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
    this.split = new ChannelSplitterNode(ctx, { numberOfOutputs: 8, channelInterpretation: 'discrete' });
    this.source.connect(this.input).connect(this.split);
    // how many channels does the media really deliver?
    this.probe = new AudioWorkletNode(ctx, 'channel-probe', {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'max', channelInterpretation: 'discrete',
    });
    this.source.connect(this.probe);
    this.probe.port.onmessage = (e) => { if (e.data.channels !== this.channels) this.#route(e.data.channels); };

    const mono = { channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers' };
    this.bed = SPK.map(() => new GainNode(ctx, mono));
    // dialogue: the centre runs through a presence EQ and a level
    this.presence = new BiquadFilterNode(ctx, { type: 'peaking', frequency: 2800, Q: 0.9, gain: 0 });
    this.dialogGain = new GainNode(ctx, { gain: 1 });
    this.bed[S.C].connect(this.presence).connect(this.dialogGain);
    this.feed = this.bed.map((b, k) => (k === S.C ? this.dialogGain : b));

    this.wetSum = new GainNode(ctx, { gain: 1 });
    // orientation slots: one convolver per loudspeaker, mono in, two ears out
    this.pool = new SlotPool({
      ctx, count: SLOTS, yaws: this.yaws,
      make: () => {
        const gain = new GainNode(ctx, { gain: 0 });
        const nodes = SPK.map(() => {
          const c = new ConvolverNode(ctx, { disableNormalization: true });
          c.connect(gain);
          return c;
        });
        gain.connect(this.wetSum);
        return { nodes, gains: [gain] };
      },
      wire: (slot, on) => slot.nodes.forEach((c, j) => (on ? this.feed[j].connect(c) : this.feed[j].disconnect(c))),
      buffers: (k) => this.set.bufs[k],
      nearLen: () => this.set.nearLen,
      silent: () => this.#silent(),
      yaw: () => this.yaw,
    });
    this.pool.update(this.yaw, true);

    // shared room tail, fed by every loudspeaker
    this.tailBus = new GainNode(ctx, { ...mono, gain: this.room });
    this.sends = this.feed.map((f, k) => {
      const g = new GainNode(ctx, { gain: this.set.sends[k] });
      f.connect(g).connect(this.tailBus);
      return g;
    });
    this.tail = new ConvolverNode(ctx, { disableNormalization: true, buffer: this.set.tail });
    this.tailBus.connect(this.tail).connect(this.wetSum);

    // LFE: band-limited, +10 dB, to both ears
    this.lfe = new GainNode(ctx, mono);
    const lp1 = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 120, Q: Math.SQRT1_2 });
    const lp2 = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 120, Q: Math.SQRT1_2 });
    this.lfe.connect(lp1).connect(lp2).connect(new GainNode(ctx, { gain: LFE_GAIN })).connect(this.wetSum);

    // the original for comparison: a standard stereo downmix
    this.downmix = new ChannelMergerNode(ctx, { numberOfInputs: 2 });
    this.drySum = new GainNode(ctx, { gain: 1 });
    this.downmix.connect(this.drySum);

    // stereo upmix (used for 2-channel input)
    this.upIn = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'discrete' });
    this.upmix = new AudioWorkletNode(ctx, 'cinema-upmix', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [5],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'discrete',
    });
    this.upSplit = new ChannelSplitterNode(ctx, { numberOfOutputs: 5 });
    this.upIn.connect(this.upmix).connect(this.upSplit);
    this.routeNodes = [];

    // night mode ("reduce loud sounds"): a slow compressor with make-up gain,
    // in parallel with the plain signal, cross-faded
    const nightPath = (src) => {
      const plain = new GainNode(ctx, { gain: this.night ? 0 : 1 });
      const comp = new DynamicsCompressorNode(ctx, { threshold: -32, knee: 10, ratio: 4, attack: 0.005, release: 0.3 });
      const made = new GainNode(ctx, { gain: this.night ? 10 ** (8 / 20) : 0 });
      const sum = new GainNode(ctx);
      src.connect(plain).connect(sum);
      src.connect(comp).connect(made).connect(sum);
      return { plain, made, sum };
    };
    this.nightWet = nightPath(this.wetSum);
    this.nightDry = nightPath(this.drySum);
    this.wet = new GainNode(ctx, { gain: this.spatial ? 1 : 0 });
    this.dry = new GainNode(ctx, { gain: this.spatial ? 0 : 1 });
    this.nightWet.sum.connect(this.wet);
    this.nightDry.sum.connect(this.dry);
    this.out = new GainNode(ctx, { gain: 1 });

    await ctx.audioWorklet.addModule(new URL('./limiter-worklet.js', import.meta.url));
    this.lookahead = Math.round(LOOKAHEAD * FS);
    const stage = new AudioWorkletNode(ctx, 'spatial-out', {
      numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2],
      channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      processorOptions: { lookahead: this.lookahead, ceiling: CEILING, releaseDbPerS: RELEASE },
    });
    this.wet.connect(stage, 0, 0);
    this.dry.connect(stage, 0, 1);
    stage.connect(this.out);
    this.attachStage(stage);
    this.out.connect(ctx.destination);
    this.setDialog(this.dialog);
    return this.info();
  }

  // ---- input layout -----------------------------------------------------
  #route(n) {
    this.channels = n;
    for (const node of this.routeNodes) node.disconnect();
    try { this.split.disconnect(this.upIn); } catch { /* not connected */ }
    try { this.input.disconnect(this.upIn); } catch { /* not connected */ }
    this.routeNodes = [];
    const ctx = this.ctx;
    const lay = LAYOUTS[Math.min(Math.max(n, 1), 8)] || LAYOUTS[2];
    const to = (k) => (k === 'LFE' ? this.lfe : this.bed[S[k]]);
    const add = (node) => { this.routeNodes.push(node); return node; };
    for (const [i, dst, g] of lay.route) {
      this.split.connect(add(new GainNode(ctx, { gain: g })), i).connect(to(dst));
    }
    if (lay.upmix) {
      this.input.connect(this.upIn);
      [[0, 'L'], [1, 'R'], [2, 'C']].forEach(([o, dst]) => {
        this.upSplit.connect(add(new GainNode(ctx, { gain: 1 })), o).connect(to(dst));
      });
      for (const [o, dst, g, d] of AMBIENCE) {
        const delay = add(new DelayNode(ctx, { delayTime: d, maxDelayTime: 0.05 }));
        this.upSplit.connect(delay, o);
        delay.connect(add(new GainNode(ctx, { gain: g }))).connect(to(dst));
      }
    }
    // original: Lo/Ro downmix; -3 dB for 5 channels and more (headroom)
    const trim = n >= 5 ? H : 1;
    for (const [i, gl, gr] of lay.down) {
      if (gl) this.split.connect(add(new GainNode(ctx, { gain: gl * trim })), i).connect(this.downmix, 0, 0);
      if (gr) this.split.connect(add(new GainNode(ctx, { gain: gr * trim })), i).connect(this.downmix, 0, 1);
    }
    if (this.onLayout) this.onLayout(this.layoutInfo());
  }

  /** What is being rendered: { channels, name, upmix }. */
  layoutInfo() {
    const lay = LAYOUTS[Math.min(Math.max(this.channels, 1), 8)] || LAYOUTS[2];
    return { channels: this.channels, name: lay.name, upmix: !!lay.upmix };
  }

  // ---- profiles -----------------------------------------------------------
  get hrtfs() {
    return this.manifest.hrtfs.map(({ id, label, note }) => ({ id, label, note }));
  }

  #entry(id) {
    const list = this.manifest.hrtfs;
    return list.find((h) => h.id === id) || list.find((h) => h.id === this.manifest.default_hrtf) || list[0];
  }

  async #fetchSet(entry) {
    const get = (f) => fetch(`profiles/cinema/${f}`).then((r) => {
      if (!r.ok) throw new Error(`profile ${f}: ${r.status}`);
      return r.arrayBuffer();
    });
    const [nb, tb] = await Promise.all([get(entry.near), get(entry.tail)]);
    const near = parseWavF32(nb), tail = parseWavF32(tb);
    if (near.sampleRate !== FS || tail.sampleRate !== FS) throw new Error('profile sample-rate mismatch');
    const stereo = (l, r) => {
      const b = new AudioBuffer({ numberOfChannels: 2, length: l.length, sampleRate: FS });
      b.copyToChannel(l, 0);
      b.copyToChannel(r, 1);
      return b;
    };
    const per = SPK.length * 2;
    const bufs = this.yaws.map((_, k) => SPK.map((_s, j) => stereo(near.channels[k * per + 2 * j], near.channels[k * per + 2 * j + 1])));
    return {
      id: entry.id, bufs, sends: entry.sends, tail: stereo(tail.channels[0], tail.channels[1]),
      nearLen: near.channels[0].length / FS,
    };
  }

  info() {
    return { sampleRate: FS, hrtfs: this.hrtfs, hrtf: this.set.id, layout: this.layoutInfo() };
  }

  /** Another measured head; while playing, crosses over to the original for a moment. */
  async setHrtf(id) {
    this.hrtfId = id;
    if (!this.pool) return null;
    const entry = this.#entry(id);
    if (entry.id === this.set.id) return this.info();
    const set = await this.#fetchSet(entry);
    if (this.hrtfId !== id) return this.info();
    const live = !this.#silent() && this.spatial;
    const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
    if (live) {
      const t = this.ctx.currentTime;
      this.wet.gain.setTargetAtTime(0, t, FADE);
      this.dry.gain.setTargetAtTime(1, t, FADE);
      await wait(FADE * 6);
    }
    this.set = set;
    this.pool.reload();
    this.tail.buffer = set.tail;
    set.sends.forEach((g, k) => { this.sends[k].gain.value = g; });
    if (live) {
      await wait(set.nearLen + 0.05);
      this.setSpatial(this.spatial);
    }
    return this.info();
  }

  // ---- controls -----------------------------------------------------------
  setSpatial(on) {
    this.spatial = on;
    if (!this.wet) return;
    const t = this.ctx.currentTime;
    this.wet.gain.setTargetAtTime(on ? 1 : 0, t, FADE);
    this.dry.gain.setTargetAtTime(on ? 0 : 1, t, FADE);
  }

  /** Room amount (tail level), 0..1.5. */
  setRoom(a) {
    this.room = a;
    if (this.tailBus) this.tailBus.gain.setTargetAtTime(a, this.ctx.currentTime, FADE);
  }

  /** 'off' | 'on' | 'strong' */
  setDialog(level) {
    this.dialog = DIALOG[level] ? level : 'off';
    if (!this.dialogGain) return;
    const [db, pres] = DIALOG[this.dialog];
    const t = this.ctx.currentTime;
    this.dialogGain.gain.setTargetAtTime(10 ** (db / 20), t, FADE);
    this.presence.gain.setTargetAtTime(pres, t, FADE);
  }

  /** Night mode: loud passages softer, quiet ones (dialogue) louder. */
  setNight(on) {
    this.night = on;
    if (!this.nightWet) return;
    const t = this.ctx.currentTime;
    for (const p of [this.nightWet, this.nightDry]) {
      p.plain.gain.setTargetAtTime(on ? 0 : 1, t, FADE * 2);
      p.made.gain.setTargetAtTime(on ? 10 ** (8 / 20) : 0, t, FADE * 2);
    }
  }

  /** Head orientation in degrees, + = turned left. The screen stays where it is. */
  setYaw(deg) {
    this.yaw = deg;
    if (this.pool) this.pool.update(deg);
  }

  get slots() { return this.pool ? this.pool.slots : undefined; }

  /** Seconds from a head-orientation update to hearing it. */
  get headDelay() {
    if (!this.ctx) return 0;
    return (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0) + YAW_TC + this.lookahead / FS;
  }
}
