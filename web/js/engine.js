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
// The only exception is a peak guard on the spatial path (limiter-worklet.js):
// its gain is exactly 1 unless a sample would exceed -1 dBFS, which only
// very loud masters reach after spatial filtering; it prevents clipping.
import { parseWavF32 } from './wav.js';

const SUPPORTED = [44100, 48000];
// Output buffer, s. The smallest buffer ('interactive', ~10 ms) underruns,
// i.e. crackles, whenever the system is briefly busy (switching windows,
// starting the camera): ~34 real-time convolutions leave little slack.
// 40 ms is safe; head-tracking prediction already accounts for it.
const LATENCY = 0.04;
const TRANSPORT_FADE = { out: 0.025, in: 0.02 };   // s, play / pause / seek fades
const FADE = 0.025;      // s, click-free switching
const YAW_TC = 0.008;    // s, smoothing of head-orientation cross-fades
const SLOTS = 8;         // orientation slots, each holding the responses of one yaw
const IDLE_AFTER = 1.0;  // s without head movement before unused slots sleep
const LOOKAHEAD = 0.0015;  // s, peak guard lookahead (also applied to the original)
const CEILING = 10 ** (-1 / 20);   // peak guard ceiling, -1 dBFS
const RELEASE = 20;      // dB/s, peak guard recovery (back to exactly 0 dB, i.e. off)
const HANDOVER_SETTLE = 0.03;   // s a gapless start stays silent after its media clock moves
const END_MARGIN = 0.06;  // s, a cross-fade ends this long before the media clock says the track ends
                          // (the element's last audio reaches the graph a little early)
const SWAP_AFTER = 0.1;  // s a slot must be silent before its response is swapped

export class SpatialEngine {
  /**
   * @param {HTMLMediaElement|HTMLMediaElement[]} media one element, or several
   *   that take turns (the next track is preloaded in the idle one, so tracks
   *   follow each other without a gap). setMedia() picks the one playing.
   */
  constructor(media) {
    this.media = Array.isArray(media) ? media : [media];
    this.audio = this.media[0];
    this.ctx = null;
    this.manifest = null;
    this.amount = 1.0;
    this.spatial = true;
    this.yaw = 0;
    this.hrtfId = null;      // measured head (HRTF) to use; null = manifest default
    this.ready = null;
    this.pausedAt = -Infinity;  // context time the music last stopped
    this.startDelay = 0.13;  // s from play() to clean audio at a gapless track change (learnt)
    for (const el of this.media) {
      el.addEventListener('pause', () => { if (el === this.audio && this.ctx) this.pausedAt = this.ctx.currentTime; });
      el.addEventListener('play', () => { if (el === this.audio) this.pausedAt = Infinity; });
      // safety net: whatever started playback, never stay muted after a fade-out
      el.addEventListener('playing', () => {
        if (el === this.audio && this.out && this.out.gain.value < 1 && !this.holding) this.fadeIn();
      });
    }
  }

  /** Make `el` (one of the elements given to the constructor) the one that plays, at full level. */
  setMedia(el) {
    const k = this.media.indexOf(el);
    if (k < 0) throw new Error('unknown media element');
    this.audio = el;
    if (this.mediaGains) {
      const g = this.mediaGains[k].gain;
      g.cancelScheduledValues(0);
      g.value = 1;
    }
  }

  /** Peak level of the last ~20 ms the playing element delivered (0 before the graph is built). */
  recentPeak() {
    if (!this.taps) return 0;
    const tap = this.taps[this.media.indexOf(this.audio)];
    const buf = new Float32Array(tap.fftSize);
    tap.getFloatTimeDomainData(buf);
    let p = 0;
    for (const v of buf) p = Math.max(p, Math.abs(v));
    return p;
  }

  /** s from a media clock that moves to clean, unspliced audio (see open()). */
  #settle() {
    return 3 * ((this.ctx && this.ctx.baseLatency) || 0.01) + 0.03;
  }

  // ---- gapless track change -------------------------------------------
  // A media element does not start cleanly (see open()), so the next track is
  // started silently a little before the current one ends (prestart). At the
  // very end the app looks at the music: if it runs on into the next track
  // (a live album, an opera), the two cross-fade, timed to end exactly where
  // the current track ends (crossfade). The price is the first ~0.1-0.2 s of
  // the next track, which pass silently under the end of this one. If the
  // track ends in silence, the next one is rewound (cancelPrestart) and,
  // once this one has ended, started at full level (handover), first note
  // intact.

  /** s before a track's end to call prestart(): learnt, ~0.1-0.2 s, more on a busy machine. */
  get prestartLead() {
    return this.startDelay * 1.25 + 0.03;
  }

  /** s before a track's end to decide and call crossfade(next, dur). */
  crossfadeLead(dur) {
    return dur + END_MARGIN + 0.01;
  }

  #gainOf(el) {
    return this.mediaGains[this.media.indexOf(el)].gain;
  }

  /** Start `next` silently; resolves once its audio runs cleanly. */
  async prestart(next) {
    const g = this.#gainOf(next);
    g.cancelScheduledValues(0);
    g.value = 0;
    const t0 = performance.now();
    await next.play();
    while (!next.paused && next.currentTime < 0.005 && performance.now() - t0 < 500) {
      await new Promise((r) => setTimeout(r, 2));
    }
    // its first callbacks still arrive spliced: stay silent through them
    await new Promise((r) => setTimeout(r, HANDOVER_SETTLE * 1000));
    this.startDelay = 0.5 * this.startDelay + 0.5 * Math.min(0.5, (performance.now() - t0) / 1000);
  }

  /** Undo prestart(): stop `next` and rewind it, still silent. */
  cancelPrestart(next) {
    next.pause();
    next.currentTime = 0;
  }

  /**
   * Cross-fade from the playing element to `next` (prestarted; `ready` is the
   * promise prestart returned) over `dur` s, ending where the current track
   * ends. If `next` is late, the old one still fades out by its end and the
   * new one comes in when ready: a short hole, never a click. Resolves once
   * the old element is paused and free for reuse.
   */
  async crossfade(next, dur, ready) {
    const prev = this.audio, ctx = this.ctx;
    const gp = this.#gainOf(prev), gn = this.#gainOf(next);
    const endAt = ctx.currentTime + Math.max(0, prev.duration - prev.currentTime);
    const end = Math.max(ctx.currentTime + 0.002, endAt - END_MARGIN);
    const start = Math.max(ctx.currentTime, end - dur);
    gp.cancelScheduledValues(0);
    gp.setValueAtTime(1, start);
    gp.linearRampToValueAtTime(0, end);
    this.audio = next;
    await ready;
    const s = Math.max(ctx.currentTime, start);
    gn.cancelScheduledValues(0);
    gn.setValueAtTime(0, s);
    gn.linearRampToValueAtTime(1, s + dur);       // ends exactly on 1
    await new Promise((r) => setTimeout(r, (Math.max(s + dur, end) - ctx.currentTime) * 1000 + 20));
    prev.pause();
    gp.cancelScheduledValues(0);
    gp.value = 1;
  }

  /** Plain change to `next` at full level, for a track that ended in silence. */
  handover(next) {
    this.setMedia(next);
    return next.play();
  }

  /**
   * True when nothing can be heard from the spatial path: the context is not
   * running, or the music stopped long enough ago that every reverb tail has
   * died away. Only then may responses be swapped and gains jump.
   */
  #silent() {
    if (!this.ctx || this.ctx.state !== 'running') return true;
    if (!this.audio.paused) return false;
    return this.ctx.currentTime - this.pausedAt > (this.manifest.length_s || 1.2) + 0.1;
  }

  // ---- transport fades: no click when playback starts, stops or jumps ----
  #fade(to, dur) {
    if (!this.out) return Promise.resolve();
    const g = this.out.gain, t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(to, t + dur);        // ends exactly on `to`
    return new Promise((r) => setTimeout(r, dur * 1000 + 15));
  }

  /** Fade the output out before the music is paused, seeks or changes track. */
  fadeOut() {
    if (!this.ctx || this.ctx.state !== 'running' || this.audio.paused) return Promise.resolve();
    return this.#fade(0, TRANSPORT_FADE.out);
  }

  /**
   * Shut the output at once; call after fadeOut() or while paused, before
   * play() or a seek. Then open() once playback runs again.
   */
  hold() {
    this.holdSeq = (this.holdSeq || 0) + 1;  // a later hold cancels an earlier open()
    if (!this.out) return Promise.resolve();
    if (!this.stage) {                       // no worklet: mute, open() fades back in
      const g = this.out.gain;
      g.cancelScheduledValues(this.ctx.currentTime);
      g.value = 0;
      return Promise.resolve();
    }
    if (!this.holding) {
      this.holding = new Promise((resolve) => {
        this.onHeld = resolve;
        this.stage.port.postMessage('hold');
      }).then(() => {
        // the gate is shut now, so unity gain here stays silent until open()
        const g = this.out.gain, t = this.ctx.currentTime;
        g.cancelScheduledValues(t);
        g.setValueAtTime(1, t);
        this.holding = null;
      });
    }
    return this.holding;
  }

  /**
   * Open again once the music really runs. A media element does not start or
   * jump cleanly: its audio is handed over once per output callback, and the
   * first callbacks after play() or a seek carry fragments with hard edges
   * (measured: up to ~2.5 callbacks). So wait for the media clock to move,
   * then for three callbacks, then ramp in.
   */
  async open() {
    const seq = this.holdSeq;
    const from = this.audio.currentTime, start = performance.now();
    await new Promise((r) => {
      const poll = () => {
        const moving = !this.audio.seeking && this.audio.currentTime > from + 0.005;
        if (moving || this.audio.paused || performance.now() - start > 600) r(); else setTimeout(poll, 5);
      };
      poll();
    });
    if (this.audio.paused) return;          // paused meanwhile: the next play opens
    const settle = this.#settle();
    await new Promise((r) => setTimeout(r, settle * 1000));
    if (seq !== this.holdSeq || this.audio.paused) return;   // jumped again meanwhile
    if (this.stage) this.stage.port.postMessage('open');
    else return this.fadeIn();
  }

  /** Timed fade back to unity gain, for when the music never stopped. */
  fadeIn() { return this.#fade(1, TRANSPORT_FADE.in); }

  init() {
    if (!this.ready) this.ready = this.#build();
    return this.ready;
  }

  async #build() {
    let ctx = new AudioContext({ latencyHint: LATENCY });
    if (!SUPPORTED.includes(ctx.sampleRate)) {
      await ctx.close();
      ctx = new AudioContext({ latencyHint: LATENCY, sampleRate: 48000 });
    }
    this.ctx = ctx;
    const fs = ctx.sampleRate;

    this.manifest = await (await fetch('profiles/manifest.json', { cache: 'no-cache' })).json();
    this.yaws = this.manifest.yaws;
    this.set = await this.#fetchSet(this.#entry(this.hrtfId));

    // every element feeds the same input; only the one playing makes sound
    this.sources = this.media.map((el) => new MediaElementAudioSourceNode(ctx, { mediaElement: el }));
    this.input = new GainNode(ctx, { channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers' });
    const split = new ChannelSplitterNode(ctx, { numberOfOutputs: 2 });
    this.direct = new GainNode(ctx, { gain: 1 });
    this.space = new GainNode(ctx, { gain: this.amount });
    this.comp = new GainNode(ctx, { gain: this.#compFor(this.amount) });
    this.wet = new GainNode(ctx, { gain: this.spatial ? 1 : 0 });
    this.dry = new GainNode(ctx, { gain: this.spatial ? 0 : 1 });
    this.out = new GainNode(ctx, { gain: 1 });

    // each element has its own gain, so one track can hand over to the next
    this.mediaGains = this.sources.map((src) => {
      const g = new GainNode(ctx, { gain: 1 });
      src.connect(g).connect(this.input);
      return g;
    });
    // level taps (before the gain): is the music still sounding as a track ends?
    this.taps = this.sources.map((src) => {
      const a = new AnalyserNode(ctx, { fftSize: 1024 });
      src.connect(a);
      return a;
    });
    this.input.connect(split);
    this.input.connect(this.dry);

    // orientation-dependent part: a fixed pool of always-connected slots,
    // each playing the responses of one pre-rendered yaw
    // Every convolver costs the same whether its gain is 0 or not, so a slot
    // that is not heard is put to sleep (its input disconnected) while the
    // head is still; all of them wake as soon as it moves.
    this.split = split;
    this.slots = Array.from({ length: SLOTS }, () => {
      const gain = new GainNode(ctx, { gain: 0 });
      const gainE = new GainNode(ctx, { gain: 0 });
      const nodes = [0, 1, 2, 3].map(() => new ConvolverNode(ctx, { disableNormalization: true }));
      nodes[0].connect(gain); nodes[1].connect(gain);
      nodes[2].connect(gainE); nodes[3].connect(gainE);
      gain.connect(this.direct);
      gainE.connect(this.space);
      return { gain, gainE, nodes, set: -1, target: 0, silentSince: 0, readyAt: 0, awake: false };
    });
    this.movedAt = -Infinity;
    this.lastYaw = this.yaw;
    this.#update(this.yaw, true);

    // shared diffuse tail
    this.tailNodes = this.set.tail.map((buffer) => new ConvolverNode(ctx, { disableNormalization: true, buffer }));
    split.connect(this.tailNodes[0], 0);
    split.connect(this.tailNodes[1], 1);
    this.tailNodes.forEach((c) => c.connect(this.space));

    this.direct.connect(this.comp);
    this.space.connect(this.comp);
    this.comp.connect(this.wet);
    // output stage on the audio thread: peak guard for the spatial path, the
    // same delay (and nothing else) for the original, so A/B stays aligned
    // and the original stays bit-exact
    this.lookahead = 0;
    try {
      await ctx.audioWorklet.addModule(new URL('./limiter-worklet.js', import.meta.url));
      this.lookahead = Math.round(LOOKAHEAD * fs);
      this.stage = new AudioWorkletNode(ctx, 'spatial-out', {
        numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
        processorOptions: { lookahead: this.lookahead, ceiling: CEILING, releaseDbPerS: RELEASE },
      });
      this.wet.connect(this.stage, 0, 0);
      this.dry.connect(this.stage, 0, 1);
      this.stage.connect(this.out);
      this.stage.port.onmessage = (e) => {
        if (e.data.held && this.onHeld) this.onHeld();
        else if (e.data.stats && this.onStats) this.onStats(e.data.stats);
      };
    } catch (err) {
      console.warn('peak guard unavailable, spatial peaks are not protected', err);
      this.stage = null;
      this.wet.connect(this.out);
      this.dry.connect(this.out);
    }
    this.out.connect(ctx.destination);

    return this.#info();
  }

  #info() {
    return {
      sampleRate: this.ctx.sampleRate, layout: this.manifest.layout, yaws: this.yaws,
      hrtfs: this.hrtfs, hrtf: this.set.id,
    };
  }

  /** Measured heads on offer: [{ id, label, note }]. */
  get hrtfs() {
    const list = this.manifest.hrtfs || [{ id: 'default', label: 'KEMAR', note: '' }];
    return list.map(({ id, label, note }) => ({ id, label, note }));
  }

  #entry(id) {
    const list = this.manifest.hrtfs;
    if (!list) return { id: 'default', files: this.manifest.files, loudness: this.manifest.loudness };
    return list.find((h) => h.id === id) || list.find((h) => h.id === this.manifest.default_hrtf) || list[0];
  }

  // download and unpack one HRTF's responses (as AudioBuffers)
  async #fetchSet(entry) {
    const fs = this.ctx.sampleRate;
    const files = entry.files[String(fs)];
    const [nearBuf, tailBuf] = await Promise.all(
      [files.near, files.tail].map((f) => fetch(`profiles/${f}`).then((r) => {
        if (!r.ok) throw new Error(`profile ${f}: ${r.status}`);
        return r.arrayBuffer();
      })));
    const near = parseWavF32(nearBuf), tail = parseWavF32(tailBuf);
    if (near.sampleRate !== fs || tail.sampleRate !== fs) throw new Error('profile sample-rate mismatch');
    const stereo = (l, r) => {
      const b = new AudioBuffer({ numberOfChannels: 2, length: l.length, sampleRate: fs });
      b.copyToChannel(l, 0);
      b.copyToChannel(r, 1);
      return b;
    };
    const bufs = this.yaws.map((_, k) => {
      const ch = near.channels.slice(k * 8, k * 8 + 8);
      return [stereo(ch[0], ch[1]), stereo(ch[2], ch[3]), stereo(ch[4], ch[5]), stereo(ch[6], ch[7])];
    });
    const [t0, t1, t2, t3] = tail.channels;
    return {
      id: entry.id, loudness: entry.loudness, bufs,
      tail: [stereo(t0, t1), stereo(t2, t3)], nearLen: near.channels[0].length / fs,
    };
  }

  /**
   * Switch to another measured head. While playing, the output crosses over to
   * the original for a moment so the swap is never heard as a gap or a click.
   */
  async setHrtf(id) {
    this.hrtfId = id;
    if (!this.slots) return null;                     // applied when the engine is built
    const entry = this.#entry(id);
    if (entry.id === this.set.id) return this.#info();
    const set = await this.#fetchSet(entry);
    if (this.hrtfId !== id) return this.#info();      // superseded meanwhile
    const live = !this.#silent() && this.spatial;
    const wait = (s) => new Promise((r) => setTimeout(r, s * 1000));
    if (live) {
      const t = this.ctx.currentTime;
      this.wet.gain.setTargetAtTime(0, t, FADE);
      this.dry.gain.setTargetAtTime(1, t, FADE);
      await wait(FADE * 6);
    }
    this.set = set;
    for (const s of this.slots) if (s.set >= 0) this.#load(s, s.set, 0, true);
    this.set.tail.forEach((b, j) => { this.tailNodes[j].buffer = b; });
    this.comp.gain.setTargetAtTime(this.#compFor(this.amount), this.ctx.currentTime, FADE);
    if (live) {
      await wait(this.set.nearLen + 0.05);            // let the new responses fill with signal
      this.setSpatial(this.spatial);
    }
    return this.#info();
  }

  // index of the lower grid orientation of the pair that brackets `yaw`
  #pair(yaw) {
    const ys = this.yaws;
    const y = Math.min(Math.max(yaw, ys[0]), ys[ys.length - 1]);
    let i = 0;
    while (i < ys.length - 2 && y > ys[i + 1]) i++;
    return { i, t: (y - ys[i]) / (ys[i + 1] - ys[i]) };
  }

  // inputs: L feeds nodes 0 and 2, R feeds nodes 1 and 3
  #wake(slot, now, initial) {
    if (slot.awake) return;
    slot.nodes.forEach((c, j) => this.split.connect(c, j % 2));
    slot.awake = true;
    // no input history after sleeping: heard only after a full response length
    slot.readyAt = initial ? 0 : Math.max(slot.readyAt, now + this.set.nearLen + 0.02);
  }

  #sleep(slot) {
    if (!slot.awake) return;
    slot.nodes.forEach((c, j) => this.split.disconnect(c, j % 2));
    slot.awake = false;
  }

  #load(slot, set, now, initial) {
    slot.set = set;
    this.set.bufs[set].forEach((b, j) => { slot.nodes[j].buffer = b; });
    // a freshly loaded convolver has no input history; it may only be heard
    // once a full response length of signal has passed through it
    slot.readyAt = initial ? 0 : now + this.set.nearLen + 0.02;
  }

  // Keep the orientations around the head in the slots, then set the gains.
  #update(yaw, initial = false) {
    // with no signal flowing (paused / suspended) nothing can be heard, so
    // responses may be swapped and gains set instantly
    initial = initial || this.#silent();
    const now = this.ctx.currentTime;
    const n = this.yaws.length;
    const { i, t } = this.#pair(yaw);
    // wanted window, nearest first: i, i+1, i-1, i+2, i-2, i+3, ...
    const want = [i, i + 1];
    for (let d = 1; want.length < SLOTS; d++) { want.push(i - d, i + 1 + d); }
    const wanted = want.filter((k) => k >= 0 && k < n).slice(0, SLOTS);
    const slotOf = new Map(this.slots.filter((s) => s.set >= 0).map((s) => [s.set, s]));
    if (Math.abs(yaw - this.lastYaw) > 0.25) { this.movedAt = now; this.lastYaw = yaw; }
    const moving = now - this.movedAt < IDLE_AFTER;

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
    // the bracketing pair is always awake; moving, every wanted orientation too
    for (const k of moving ? wanted : [i, i + 1].filter((_, j) => (j ? t : 1 - t) > 0)) {
      const s = slotOf.get(k);
      if (s) this.#wake(s, now, initial);
    }
    const ready = [...slotOf].filter(([, s]) => s.awake && (s.readyAt <= now || s.target > 0));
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
    const settled = [[i, 1 - t], [i + 1, t]].every(([k, w]) => w <= 0 || k >= n
      || (slotOf.has(k) && slotOf.get(k).awake && slotOf.get(k).readyAt <= now));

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

    // still head: only what is heard keeps running; a slot whose gain went to
    // zero sleeps once that fade has fully decayed
    let sleepy = false;
    for (const s of this.slots) {
      if (s.target > 0) { this.#wake(s, now, initial); continue; }
      if (moving && wanted.includes(s.set)) continue;
      if (initial || now - s.silentSince > SWAP_AFTER) this.#sleep(s); else sleepy = true;
    }
    // come back by ourselves: the head may already be still and send no more updates
    let again = Infinity;
    if (!settled) again = 30;
    else if (moving) again = (this.movedAt + IDLE_AFTER - now) * 1000 + 20;
    else if (sleepy) again = SWAP_AFTER * 1000 + 20;
    if (again < Infinity) this.retry = setTimeout(() => this.#update(this.yaw), again);
  }

  // static loudness match from the manifest table (energy vs. amount)
  #compFor(a) {
    const table = this.set.loudness[String(this.ctx.sampleRate)];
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
    if (!this.space) return;                 // not built yet: #build reads this.amount
    const t = this.ctx.currentTime;
    this.space.gain.setTargetAtTime(a, t, FADE);
    this.comp.gain.setTargetAtTime(this.#compFor(a), t, FADE);
  }

  setSpatial(on) {
    this.spatial = on;
    if (!this.wet) return;                   // not built yet: #build reads this.spatial
    const t = this.ctx.currentTime;
    this.wet.gain.setTargetAtTime(on ? 1 : 0, t, FADE);
    this.dry.gain.setTargetAtTime(on ? 0 : 1, t, FADE);
  }

  /** Seconds from a head-orientation update to hearing it (output buffer + cross-fade). */
  get headDelay() {
    if (!this.ctx) return 0;
    return (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0) + YAW_TC + this.lookahead / this.ctx.sampleRate;
  }

  /** Peak-guard activity since start: { reduced (samples), minGain, total (samples) }. */
  guardStats() {
    if (!this.stage) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.onStats = resolve;
      this.stage.port.postMessage('stats');
    });
  }

  /** Head orientation in degrees, + = turned left. The stage stays fixed in the room. */
  setYaw(deg) {
    this.yaw = deg;
    if (this.slots) this.#update(deg);
  }
}
