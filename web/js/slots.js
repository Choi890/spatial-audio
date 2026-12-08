// Head-orientation slots, shared by the music and the film engine.
//
// The direction-dependent part of a binaural response is pre-rendered for a
// grid of head orientations (yaws). A fixed pool of always-connected convolver
// slots holds the orientations around the current one; head tracking only
// changes slot gains (a cross-fade between the two nearest orientations) and,
// ahead of time, swaps the response of a slot that is silent. The audio graph
// is never re-wired while sound runs through a slot, so head movement cannot
// cause dropouts.
//
// Every convolver costs the same whether its gain is 0 or not, so a slot that
// is not heard is put to sleep (its inputs disconnected) once the head has
// been still for a moment; all of them wake as soon as it moves. A slot that
// was asleep or got a new response is heard only after a full response length
// of signal has passed through it (no missing input history, no click).

const YAW_TC = 0.008;    // s, smoothing of head-orientation cross-fades
const IDLE_AFTER = 1.0;  // s without head movement before unused slots sleep
const SWAP_AFTER = 0.1;  // s a slot must be silent before its response is swapped

export class SlotPool {
  /**
   * @param {object} o
   * @param {BaseAudioContext} o.ctx
   * @param {number} o.count            number of slots
   * @param {number[]} o.yaws           pre-rendered orientations, ascending
   * @param {() => {nodes: ConvolverNode[], gains: GainNode[]}} o.make   builds one slot
   * @param {(slot: object, on: boolean) => void} o.wire   connects / disconnects a slot's inputs
   * @param {(k: number) => AudioBuffer[]} o.buffers   responses of orientation k, one per node
   * @param {() => number} o.nearLen    response length, s
   * @param {() => boolean} o.silent    nothing can be heard (responses may be swapped instantly)
   * @param {() => number} o.yaw        current head orientation (for self-scheduled updates)
   */
  constructor(o) {
    this.o = o;
    this.ctx = o.ctx;
    this.yaws = o.yaws;
    this.slots = Array.from({ length: o.count }, () => ({
      ...o.make(), set: -1, target: 0, silentSince: 0, readyAt: 0, awake: false,
    }));
    this.movedAt = -Infinity;
    this.lastYaw = o.yaw();
  }

  // index of the lower grid orientation of the pair that brackets `yaw`
  #pair(yaw) {
    const ys = this.yaws;
    const y = Math.min(Math.max(yaw, ys[0]), ys[ys.length - 1]);
    let i = 0;
    while (i < ys.length - 2 && y > ys[i + 1]) i++;
    return { i, t: (y - ys[i]) / (ys[i + 1] - ys[i]) };
  }

  #wake(slot, now, initial) {
    if (slot.awake) return;
    this.o.wire(slot, true);
    slot.awake = true;
    // no input history after sleeping: heard only after a full response length
    slot.readyAt = initial ? 0 : Math.max(slot.readyAt, now + this.o.nearLen() + 0.02);
  }

  #sleep(slot) {
    if (!slot.awake) return;
    this.o.wire(slot, false);
    slot.awake = false;
  }

  #load(slot, set, now, initial) {
    slot.set = set;
    this.o.buffers(set).forEach((b, j) => { slot.nodes[j].buffer = b; });
    // a freshly loaded convolver has no input history; it may only be heard
    // once a full response length of signal has passed through it
    slot.readyAt = initial ? 0 : now + this.o.nearLen() + 0.02;
  }

  /** Reload every loaded slot's responses (another HRTF); call only while nothing is heard. */
  reload() {
    for (const s of this.slots) if (s.set >= 0) this.#load(s, s.set, 0, true);
  }

  /** Keep the orientations around the head in the slots, then set the gains. */
  update(yaw, initial = false) {
    // with no signal flowing (paused / suspended) nothing can be heard, so
    // responses may be swapped and gains set instantly
    initial = initial || this.o.silent();
    const now = this.ctx.currentTime;
    const n = this.yaws.length;
    const count = this.slots.length;
    const { i, t } = this.#pair(yaw);
    // wanted window, nearest first: i, i+1, i-1, i+2, i-2, i+3, ...
    const want = [i, i + 1];
    for (let d = 1; want.length < count; d++) { want.push(i - d, i + 1 + d); }
    const wanted = want.filter((k) => k >= 0 && k < n).slice(0, count);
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

    clearTimeout(this.retry);
    const settled = [[i, 1 - t], [i + 1, t]].every(([k, w]) => w <= 0 || k >= n
      || (slotOf.has(k) && slotOf.get(k).awake && slotOf.get(k).readyAt <= now));

    for (const s of this.slots) {
      const w = targets.get(s) || 0;
      if (Math.abs(w - s.target) < 1e-6) continue;
      if (w === 0) s.silentSince = now;
      s.target = w;
      for (const g of s.gains) {
        if (initial) { g.gain.cancelScheduledValues(0); g.gain.value = w; }
        else g.gain.setTargetAtTime(w, now, YAW_TC);
      }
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
    if (again < Infinity) this.retry = setTimeout(() => this.update(this.o.yaw()), again);
  }
}

export { YAW_TC };
