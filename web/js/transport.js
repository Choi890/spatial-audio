// Click-free play / pause / seek for an engine that plays media elements
// through Web Audio. Shared by the music and the film engine.
//
// Subclasses build the graph and set this.ctx, this.out (the last GainNode)
// and this.stage (the 'spatial-out' worklet with the transport gate, or null),
// and call this.attachStage() once the stage exists.

const TRANSPORT_FADE = { out: 0.025, in: 0.02 };   // s, play / pause / seek fades

export class MediaTransport {
  /** @param {HTMLMediaElement|HTMLMediaElement[]} media */
  constructor(media) {
    this.media = Array.isArray(media) ? media : [media];
    this.audio = this.media[0];
    this.ctx = null;
    this.out = null;
    this.stage = null;
    this.pausedAt = -Infinity;  // context time the media last stopped
    for (const el of this.media) {
      el.addEventListener('pause', () => { if (el === this.audio && this.ctx) this.pausedAt = this.ctx.currentTime; });
      el.addEventListener('play', () => { if (el === this.audio) this.pausedAt = Infinity; });
      // safety net: whatever started playback, never stay muted after a fade-out
      el.addEventListener('playing', () => {
        if (el === this.audio && this.out && this.out.gain.value < 1 && !this.holding) this.fadeIn();
      });
    }
  }

  /** Route the stage's messages: the gate is shut, peak-guard statistics. */
  attachStage(stage) {
    this.stage = stage;
    stage.port.onmessage = (e) => {
      if (e.data.held && this.onHeld) this.onHeld();
      else if (e.data.stats && this.onStats) this.onStats(e.data.stats);
    };
  }

  /** s from a media clock that moves to clean, unspliced audio (see open()). */
  settleTime() {
    return 3 * ((this.ctx && this.ctx.baseLatency) || 0.01) + 0.03;
  }

  #fade(to, dur) {
    if (!this.out) return Promise.resolve();
    const g = this.out.gain, t = this.ctx.currentTime;
    g.cancelScheduledValues(t);
    g.setValueAtTime(g.value, t);
    g.linearRampToValueAtTime(to, t + dur);        // ends exactly on `to`
    return new Promise((r) => setTimeout(r, dur * 1000 + 15));
  }

  /** Fade the output out before the media is paused, seeks or changes. */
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
   * Open again once the media really runs. A media element does not start or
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
    await new Promise((r) => setTimeout(r, this.settleTime() * 1000));
    if (seq !== this.holdSeq || this.audio.paused) return;   // jumped again meanwhile
    if (this.stage) this.stage.port.postMessage('open');
    else return this.fadeIn();
  }

  /** Timed fade back to unity gain, for when the media never stopped. */
  fadeIn() { return this.#fade(1, TRANSPORT_FADE.in); }

  /** Start the context (needs a user gesture the first time). */
  async resume() {
    await this.init();
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  /** Pause the context when the engine is not in use, to save the CPU. */
  async suspend() {
    if (this.ctx && this.ctx.state === 'running') await this.ctx.suspend();
  }
}
