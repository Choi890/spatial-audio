// Plays a film while FFmpeg is still converting it (Media Source Extensions).
//
// The server writes fragmented MP4 and serves it as it grows (/live): the
// init segment, then the fragments from the one at or before a time. This
// feeds them to a SourceBuffer, a little ahead of playback (memory stays
// bounded: what lies well behind is let go), and follows seeks:
//   - a time already buffered: nothing to do;
//   - a time FFmpeg has written: join the stream again from there;
//   - a time FFmpeg has not reached (and will not soon): ask for a new run
//     that starts there (onFar), then join that one.
// Fragments carry the film's own clock (the server's run.offset maps them to
// the player's), so runs that start at different places line up.

const AHEAD = 90;        // s of film buffered ahead before reading pauses
const BEHIND = 45;       // s kept behind the playhead
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class LiveStream {
  /**
   * @param {HTMLVideoElement} video
   * @param {{ id: string, mime: string, duration: number, run: object, onFar: (t: number) => void }} o
   */
  constructor(video, { id, mime, duration, run, onFar }) {
    Object.assign(this, { video, id, mime, duration, onFar });
    this.setRun(run);
    this.gen = 0;              // which feed is current: an older one stops at its next step
    this.ctrl = null;
    this.sb = null;
    this.done = false;         // the current run is fully written
    this.rate = 0;             // s of film converted per s (for "wait or start over")
    this.ahead = AHEAD;        // read ahead this far: less once the browser says it is full
    this.ms = new MediaSource();
    this.url = URL.createObjectURL(this.ms);
    this.ms.addEventListener('sourceopen', () => this.open(), { once: true });
    this.onSeeking = () => this.seeking();
    this.onTime = () => this.trim();
    this.onWaiting = () => this.jumpGap();
    video.addEventListener('seeking', this.onSeeking);
    video.addEventListener('timeupdate', this.onTime);
    video.addEventListener('waiting', this.onWaiting);
  }

  static supported(mime) {
    return !!(mime && window.MediaSource && MediaSource.isTypeSupported(mime));
  }

  setRun(run) {
    this.run = run.n;
    this.offset = run.offset || 0;
    this.start = run.start || 0;
    this.upTo = run.upTo ?? this.start;
    this.done = !!run.done;
  }

  /** Status from the server: how far FFmpeg is. */
  update(run) {
    if (!run || run.n !== this.run) return;
    const now = performance.now();
    if (run.upTo != null && this.seen && run.upTo > this.seen.upTo) {
      const r = (run.upTo - this.seen.upTo) / ((now - this.seen.at) / 1000);
      this.rate = this.rate ? this.rate * 0.7 + r * 0.3 : r;
    }
    if (run.upTo != null) this.seen = { upTo: run.upTo, at: now };
    this.upTo = run.upTo ?? this.upTo;
    this.done = !!run.done;
  }

  open() {
    this.ms.duration = this.duration;
    this.sb = this.ms.addSourceBuffer(this.mime);
    this.feed(this.start);
  }

  /** A new run (it starts at run.start): join it there. */
  join(run, t) {
    this.setRun(run);
    this.seen = null;
    this.rate = 0;
    this.feed(t);
  }

  destroy() {
    this.gen++;
    if (this.ctrl) this.ctrl.abort();
    this.video.removeEventListener('seeking', this.onSeeking);
    this.video.removeEventListener('timeupdate', this.onTime);
    this.video.removeEventListener('waiting', this.onWaiting);
    URL.revokeObjectURL(this.url);
  }

  buffered(t) {
    const b = this.video.buffered;
    for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.05 && t < b.end(i) - 0.1) return b.end(i);
    return 0;
  }

  seeking() {
    const t = this.video.currentTime;
    if (this.buffered(t)) return;
    if (t >= this.start - 0.5 && (t <= this.upTo + 1 || this.done)) { this.feed(t); return; }
    // not written yet: wait if FFmpeg gets there within a few seconds, else start a run there
    const wait = t < this.start ? Infinity : this.rate > 0 ? (t - this.upTo) / this.rate : Infinity;
    if (wait < 4) this.feed(Math.min(t, this.upTo));
    else this.onFar(t);
  }

  async idle() {
    while (this.sb && this.sb.updating) await new Promise((r) => this.sb.addEventListener('updateend', r, { once: true }));
  }

  /** Reads the run from the fragment at or before t, appending as it comes. */
  async feed(t, tries = 0) {
    const g = ++this.gen;
    if (this.ctrl) this.ctrl.abort();
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    if (!this.sb) return;
    await this.idle();
    if (g !== this.gen) return;
    if (this.ms.readyState === 'open') {
      try { this.sb.abort(); } catch { /* nothing pending */ }
    }
    this.sb.timestampOffset = this.offset;
    // a dropped connection (not one we cut) is taken up again from where the buffer ends:
    // given up, the playhead would wait there for good
    const again = async () => {
      if (g !== this.gen || ctrl.signal.aborted || tries >= 5) return;
      await sleep(250 * (tries + 1));
      if (g !== this.gen) return;
      const ct = this.video.currentTime;
      this.feed(this.buffered(ct) || ct, tries + 1);
    };
    let resp;
    try {
      resp = await fetch(`/api/media/${this.id}/live?run=${this.run}&t=${Math.max(0, t)}`, { signal: ctrl.signal, cache: 'no-store' });
    } catch { again(); return; }
    if (!resp.ok || g !== this.gen) { if (resp.ok) resp.body.cancel().catch(() => {}); return; }
    const reader = resp.body.getReader();
    try {
      for (;;) {
        // enough ahead: stop reading (the server waits; memory stays bounded)
        while (g === this.gen && this.buffered(this.video.currentTime) - this.video.currentTime > this.ahead) await sleep(400);
        if (g !== this.gen) { reader.cancel().catch(() => {}); return; }
        const { value, done } = await reader.read();
        if (done) break;
        tries = 0;                             // data came: a later drop gets its own tries
        if (!(await this.append(value, g))) { reader.cancel().catch(() => {}); return; }
      }
    } catch { again(); return; }
    // the run's end reached: the film ends here (if this run was complete)
    // asked once, the server may not have marked it yet (the stream ends a moment before): ask a few times
    for (let i = 0; i < 12 && g === this.gen; i++) {
      const st = await fetch(`/api/media/${this.id}/status`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
      if (g !== this.gen || (st && st.run && st.run.n !== this.run)) return;
      if (st && st.run && (st.run.done || st.state === 'done')) {
        await this.idle();
        if (g === this.gen && this.ms.readyState === 'open') { try { this.ms.endOfStream(); } catch { /* reopened */ } }
        return;
      }
      await sleep(250);
    }
  }

  async append(bytes, g) {
    for (;;) {
      await this.idle();
      if (g !== this.gen) return false;
      try {
        this.sb.appendBuffer(bytes);
        this.sb.addEventListener('updateend', () => this.jumpGap(), { once: true });
        return true;
      } catch (err) {
        if (err.name !== 'QuotaExceededError') { console.warn('stream:', err); return false; }
        // full: Chrome holds only some 12 MB of sound, 20-30 s of 5.1 FLAC. Read less far ahead
        // from now on, make room, and wait for playback to use some up: given up, the film
        // would stop where the buffer ends (until a seek reads again)
        const ct = this.video.currentTime;
        const ahead = this.buffered(ct) - ct;
        if (ahead > 4) this.ahead = Math.max(6, Math.min(this.ahead, Math.floor(ahead * 0.8)));
        this.freeUp(ahead < 3 ? 1 : 8);
        await sleep(400);
      }
    }
  }

  /** Room in a full buffer: stretches left ahead by earlier seeks, then what lies behind (all but `behind` s). */
  freeUp(behind) {
    const sb = this.sb;
    const ct = this.video.currentTime;
    const b = this.video.buffered;
    if (!sb || sb.updating || this.ms.readyState !== 'open') return;
    for (let i = b.length - 1; i >= 0; i--) {
      if (b.start(i) > ct + 2) { try { sb.remove(b.start(i), b.end(i)); } catch { /* busy */ } return; }
    }
    if (b.length && b.start(0) < ct - behind) { try { sb.remove(0, ct - behind); } catch { /* busy */ } }
  }

  /**
   * A run starting part-way begins at its first frame, a few hundredths after
   * the time asked for (and a copied picture at the keyframe before it): the
   * playhead can sit in a sliver with nothing buffered, where Chrome waits for
   * good (a seek there never completes). Step over such a gap (up to 1.5 s) to
   * the data just ahead.
   */
  jumpGap() {
    const v = this.video;
    // also while seeking: a seek into the sliver never completes on its own
    if (v.readyState >= 3 || v.ended) return;
    const t = v.currentTime;
    const b = v.buffered;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) && t < b.end(i) - 0.1) return;            // in buffered data: just loading
      if (b.start(i) > t && b.start(i) - t < 1.5) { v.currentTime = b.start(i) + 0.01; return; }
    }
  }

  /** Lets go of the film well behind the playhead. */
  trim(now = false) {
    const sb = this.sb;
    const ct = this.video.currentTime;
    const b = this.video.buffered;
    if (!sb || sb.updating || !b.length || this.ms.readyState === 'closed') return;
    const keep = ct - (now ? 10 : BEHIND);
    if (b.start(0) < keep - (now ? 0 : 15)) { try { sb.remove(0, keep); } catch { /* busy */ } }
  }
}
