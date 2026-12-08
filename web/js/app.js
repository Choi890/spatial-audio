import { SpatialEngine } from './engine.js';
import { HeadTracker } from './headtrack.js';
import { typing } from './keys.js';
import { HRTF_KEY, HRTF_TEXT, HRTF_TIP, TRACK_TEXT, fmt, mode, setFill } from './labels.js';

const $ = (id) => document.getElementById(id);
// two players take turns: the one playing, and the next track preloaded in
// the other, so one track runs into the next without a gap
const players = [$('audio'), $('audio2')];
let audio = players[0];
const spare = () => (audio === players[0] ? players[1] : players[0]);
const engine = new SpatialEngine(players);

// remembered settings, restored before the engine is built
const KEY = { hrtf: HRTF_KEY, amount: 'spatial.amount', mode: 'spatial.mode' };
const saved = {
  amount: Number(localStorage.getItem(KEY.amount) ?? 100),
  spatial: localStorage.getItem(KEY.mode) !== 'original',
};
if (!(saved.amount >= 0 && saved.amount <= 150)) saved.amount = 100;
engine.hrtfId = localStorage.getItem(KEY.hrtf);
engine.amount = saved.amount / 100;
engine.spatial = saved.spatial;

const ui = {
  app: document.querySelector('.app'),
  title: $('title'), subtitle: $('subtitle'), meta: $('meta'),
  open: $('open'), file: $('file'), drop: $('drop'),
  seek: $('seek'), cur: $('cur'), dur: $('dur'),
  play: $('play'), prev: $('prev'), next: $('next'),
  mSpatial: $('m-spatial'), mOriginal: $('m-original'),
  controls: document.querySelector('.controls'),
  amount: $('amount'), amountV: $('amount-v'),
  queue: $('queue'),
  track: $('track'), trackLabel: $('track-label'),
  ears: $('ears'), hrtf: $('hrtf'),
};

const state = { tracks: [], index: -1, next: -1, seeking: false, layout: null };   // next: track in spare()

// ---------------------------------------------------------------- engine
let engineInfo = null;
async function ensureEngine() {
  if (engineInfo) return engineInfo;
  try {
    engineInfo = await engine.init();
    state.layout = engineInfo.layout;
    buildHrtfPicker(engineInfo);
    ui.meta.textContent = `${(engineInfo.sampleRate / 1000).toFixed(1)} kHz · 32-bit float · 헤드폰 권장`;
  } catch (err) {
    console.error(err);
    ui.meta.textContent = '공간 프로필을 불러오지 못했습니다';
    throw err;
  }
  return engineInfo;
}
// load the profile early so the first play is instant (context resumes on gesture)
ensureEngine().catch(() => {});

// ---------------------------------------------------------------- tracks
const AUDIO_EXT = /\.(flac|wav|wave|aiff?|m4a|alac|aac|mp3|ogg|oga|opus|webm|caf)$/i;

function parseName(file) {
  const base = file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  return m ? { artist: m[1].replace(/^\d+[\s.]+/, ''), title: m[2] } : { artist: '', title: base.replace(/^\d+[\s.-]+/, '') || base };
}

function addFiles(list) {
  const files = [...list].filter((f) => f.type.startsWith('audio/') || AUDIO_EXT.test(f.name));
  if (!files.length) return;
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const first = state.tracks.length;
  for (const f of files) state.tracks.push({ file: f, url: null, ...parseName(f) });
  renderQueue();
  if (state.index < 0 || audio.paused) load(first, true);
  else { ui.next.disabled = false; preloadNext(); }
}

const urlOf = (i) => { const t = state.tracks[i]; return (t.url = t.url || URL.createObjectURL(t.file)); };
// free the files no player holds any more
function releaseUrls() {
  state.tracks.forEach((t, i) => {
    if (t.url && i !== state.index && i !== state.next) { URL.revokeObjectURL(t.url); t.url = null; }
  });
}
// load the following track into the idle player, ready to take over
function preloadNext() {
  const i = state.index + 1, el = spare();
  if (handing) return;                       // the spare still fades out; done when it is free
  if (i < state.tracks.length && state.next !== i) {
    state.next = i;
    el.src = urlOf(i);
    el.load();
  } else if (i >= state.tracks.length && state.next >= 0) {
    state.next = -1;
    el.removeAttribute('src');
    el.load();
  }
  releaseUrls();
}

async function load(i, autoplay) {
  if (i < 0 || i >= state.tracks.length) return;
  handoverSeq++;                             // a pending gapless change is off
  await engine.fadeOut();                    // no click when a playing track is cut
  if (i === state.next && !spare().error) {  // already loaded in the spare player
    audio.pause();
    audio = spare();
    audio.pause();
    if (audio.currentTime) audio.currentTime = 0;   // it may have been started for a gapless change
    state.next = -1;
  } else {
    audio.src = urlOf(i);
  }
  engine.setMedia(audio);
  state.index = i;
  showTrack();
  preloadNext();
  if (autoplay) play();
}

// tell the OS where playback is; it moves the scrubber on by itself from there
function updatePosition(at) {
  const ms = navigator.mediaSession;
  if (!ms || !ms.setPositionState) return;
  const d = audio.duration;
  try {
    if (!(d > 0 && isFinite(d))) { ms.setPositionState(); return; }
    const pos = Math.max(0, Math.min(at ?? audio.currentTime, d));
    ms.setPositionState({ duration: d, playbackRate: audio.playbackRate || 1, position: pos });
  } catch { /* a stale value during a track change; the next event corrects it */ }
}

function showTrack() {
  const i = state.index, t = state.tracks[i];
  ui.title.textContent = t.title;
  ui.subtitle.textContent = t.artist || t.file.name;
  document.title = `${t.title} · Spatial`;
  [ui.play, ui.seek].forEach((el) => (el.disabled = false));
  ui.prev.disabled = i === 0;
  ui.next.disabled = i === state.tracks.length - 1;
  ui.dur.textContent = fmt(audio.duration);
  updatePosition();
  renderQueue();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist || '', album: 'Spatial' });
  }
}

// ---------------------------------------------------------------- gapless track change
// Shortly before a track ends, the next one starts silently in the spare
// player. Right at the end: if the music is still sounding, it runs on into
// the next track with a short cross-fade (a live album, an opera); if the
// track has gone quiet, the next one is rewound and starts at full level the
// moment this one ends, so its first note stays intact.
const XFADE = 0.015;                         // s
const QUIET = 10 ** (-50 / 20);              // peak below -50 dBFS counts as silence
let handoverSeq = 0, handing = false, armed = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function becomeNext() {
  audio = spare();
  state.index = state.next;
  state.next = -1;
  showTrack();
}
function nextReady() {
  const el = spare();
  return state.next === state.index + 1 && !el.error && el.readyState >= 3;
}
// called often while playing; arms a precise timer for the last stretch
function watchEnd() {
  if (armed || handing || audio.paused || !audio.duration || !nextReady()) return;
  if (audio.duration - audio.currentTime > 1.0) return;
  armed = true;
  nearEnd(audio, handoverSeq).finally(() => { armed = false; });
}
async function nearEnd(el, seq) {
  const live = () => el === audio && seq === handoverSeq && !el.paused && !el.seeking;
  const rest = () => el.duration - el.currentTime;
  while (live() && rest() > engine.prestartLead) await sleep(Math.max(1, (rest() - engine.prestartLead) * 500));
  if (!live() || !nextReady()) return;
  const next = spare();
  handing = true;
  try {
    const ready = engine.prestart(next);
    const DEC = engine.crossfadeLead(XFADE);
    while (live() && rest() > DEC) await sleep(Math.min(5, (rest() - DEC) * 1000));
    if (live() && engine.recentPeak() > QUIET) {          // the music runs on: cross-fade
      becomeNext();
      await engine.crossfade(next, XFADE, ready);
    } else {                                              // quiet end (or stopped): rewind it
      await ready.catch(() => {});
      engine.cancelPrestart(next);
      if (el === audio && el.ended && seq === handoverSeq) await handoverNow();
    }
  } catch (err) {
    if (err && err.name !== 'AbortError') console.error(err);
  } finally {
    handing = false;
  }
  preloadNext();                             // the old player is free now
}
// start the next track at once at full level (this one ended in silence)
async function handoverNow() {
  const next = spare();
  handoverSeq++;
  becomeNext();
  try {
    await engine.handover(next);
  } catch (err) {
    if (err && err.name !== 'AbortError') console.error(err);
  }
  preloadNext();
}

function renderQueue() {
  ui.queue.replaceChildren();
  if (state.tracks.length < 2) return;
  state.tracks.forEach((t, i) => {
    const li = document.createElement('li');
    if (i === state.index) li.className = 'cur';
    const n = document.createElement('span'); n.className = 'n'; n.textContent = String(i + 1);
    const s = document.createElement('span'); s.className = 't';
    s.textContent = t.artist ? `${t.title} — ${t.artist}` : t.title;
    li.append(n, s);
    li.addEventListener('click', () => load(i, true));
    ui.queue.append(li);
  });
}

// ---------------------------------------------------------------- transport
let transportOp = 0;                         // latest play/pause request wins
async function play() {
  transportOp++;
  try {
    await ensureEngine();
    await engine.resume();
    if (!audio.paused) { engine.fadeIn(); return; }   // pressed again during the pause fade
    await engine.hold();                     // silent until the stream runs cleanly
    await audio.play();
    engine.open();
  } catch (err) {
    engine.fadeIn();
    if (err && err.name !== 'AbortError') console.error(err);
  }
}
async function pause() {
  const op = ++transportOp;
  handoverSeq++;
  await engine.fadeOut();
  if (op === transportOp) audio.pause();       // not if play was pressed meanwhile
}
// jump without a click: fade out, hold the output shut while the stream is
// spliced, open again once the new position plays cleanly
// Requests that arrive while a jump is under way (dragging the OS media
// scrubber, a held arrow key) only move its target: one jump, to the last.
let seekTarget = null;
async function seekTo(t) {
  handoverSeq++;
  t = Math.max(0, Math.min(t, audio.duration || 0));
  if (audio.paused) { audio.currentTime = t; updatePosition(t); return; }
  const busy = seekTarget !== null;
  seekTarget = t;
  updatePosition(t);
  if (busy) return;
  try {
    await engine.fadeOut();
    await engine.hold();
    audio.currentTime = seekTarget;
  } finally {
    seekTarget = null;
  }
  engine.open();
}
const seekBy = (d) => seekTo((seekTarget ?? audio.currentTime) + d);
const toggle = () => (audio.paused ? play() : pause());

ui.play.addEventListener('click', toggle);
ui.prev.addEventListener('click', () => (audio.currentTime > 3 ? seekTo(0) : load(state.index - 1, true)));
ui.next.addEventListener('click', () => load(state.index + 1, true));
// both players report here; only the one playing counts
const on = (type, fn) => players.forEach((el) => el.addEventListener(type, (e) => { if (el === audio) fn(e); }));
const setPlaying = (st) => { if (navigator.mediaSession) navigator.mediaSession.playbackState = st; };
on('play', () => { ui.app.classList.add('playing'); setPlaying('playing'); updatePosition(); });
on('pause', () => {
  if (!audio.ended) { ui.app.classList.remove('playing'); setPlaying('paused'); }
  updatePosition();
});
on('seeked', () => { if (seekTarget === null) updatePosition(); });
on('ratechange', () => updatePosition());
on('ended', () => {
  if (state.index >= state.tracks.length - 1) { ui.app.classList.remove('playing'); setPlaying('paused'); return; }
  if (handing) return;                       // nearEnd() takes care of it
  if (nextReady()) handoverNow();            // ended in silence: next one at once
  else load(state.index + 1, true);
});
on('error', () => {
  if (state.index < 0) return;
  ui.subtitle.textContent = '이 형식은 브라우저에서 재생할 수 없습니다';
});


on('loadedmetadata', () => { ui.dur.textContent = fmt(audio.duration); updatePosition(); });
on('timeupdate', () => {
  watchEnd();
  if (state.seeking || !audio.duration) return;
  ui.seek.value = Math.round((audio.currentTime / audio.duration) * 1000);
  setFill(ui.seek);
  ui.cur.textContent = fmt(audio.currentTime);
});
ui.seek.addEventListener('input', () => {
  state.seeking = true;
  setFill(ui.seek);
  ui.cur.textContent = fmt((ui.seek.value / 1000) * (audio.duration || 0));
});
ui.seek.addEventListener('change', () => {
  if (audio.duration) seekTo((ui.seek.value / 1000) * audio.duration);
  state.seeking = false;
});

// ---------------------------------------------------------------- ears (HRTF)
function markHrtf(id) {
  for (const b of ui.hrtf.children) {
    const on = b.dataset.id === id;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
}
function buildHrtfPicker(info) {
  if (!info.hrtfs || info.hrtfs.length < 2) return;
  ui.hrtf.replaceChildren(...info.hrtfs.map((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.id = h.id;
    b.setAttribute('role', 'radio');
    b.textContent = HRTF_TEXT[h.id] || h.label;
    b.title = HRTF_TIP[h.id] || h.note;
    b.addEventListener('click', () => chooseHrtf(h.id, b));
    return b;
  }));
  markHrtf(info.hrtf);
  ui.ears.hidden = false;
}
async function chooseHrtf(id, button) {
  markHrtf(id);
  button.classList.add('busy');
  try {
    const info = await engine.setHrtf(id);
    localStorage.setItem(KEY.hrtf, id);
    if (info) markHrtf(info.hrtf);
  } catch (err) {
    console.error(err);
    markHrtf(engine.set ? engine.set.id : null);
  } finally {
    button.classList.remove('busy');
  }
}

// ---------------------------------------------------------------- spatial controls
function setSpatial(on) {
  engine.setSpatial(on);
  ui.mSpatial.classList.toggle('on', on);
  ui.mOriginal.classList.toggle('on', !on);
  ui.mSpatial.setAttribute('aria-pressed', String(on));
  ui.mOriginal.setAttribute('aria-pressed', String(!on));
  ui.controls.classList.toggle('bypass', !on);
  field.target = on ? 1 : 0;
  localStorage.setItem(KEY.mode, on ? 'spatial' : 'original');
}
ui.mSpatial.addEventListener('click', () => setSpatial(true));
ui.mOriginal.addEventListener('click', () => setSpatial(false));

function setAmount(v) {
  ui.amount.value = String(v);
  ui.amountV.textContent = String(v);
  setFill(ui.amount);
  engine.setAmount(v / 100);
  field.amount = v / 100;
}
ui.amount.addEventListener('input', () => setAmount(Number(ui.amount.value)));
ui.amount.addEventListener('change', () => localStorage.setItem(KEY.amount, ui.amount.value));

// ---------------------------------------------------------------- head tracking
const tracker = new HeadTracker(
  (yaw) => { engine.setYaw(yaw); field.yaw = yaw; },
  (st) => {
    ui.trackLabel.textContent = TRACK_TEXT[st] || TRACK_TEXT.off;
    const on = st !== 'off' && st !== 'denied';
    ui.track.classList.toggle('on', on);
    ui.track.setAttribute('aria-pressed', String(on));
  },
  () => engine.headDelay,
);
async function toggleTracking() {
  if (tracker.running) { tracker.stop(); return; }
  try {
    await ensureEngine();
    await tracker.start();
  } catch (err) {
    console.error(err);
    setTimeout(() => { if (!tracker.running) ui.trackLabel.textContent = TRACK_TEXT.off; }, 2500);
  }
}
ui.track.addEventListener('click', toggleTracking);

// ---------------------------------------------------------------- files
ui.open.addEventListener('click', () => ui.file.click());
ui.file.addEventListener('change', () => { addFiles(ui.file.files); ui.file.value = ''; });

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (mode() !== 'music') return;
  e.preventDefault(); dragDepth++; ui.drop.classList.add('show');
});
window.addEventListener('dragleave', () => {
  if (mode() !== 'music') return;
  if (--dragDepth <= 0) { dragDepth = 0; ui.drop.classList.remove('show'); }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (mode() !== 'music') return;
  dragDepth = 0;
  ui.drop.classList.remove('show');
  addFiles(e.dataTransfer.files);
});

// ---------------------------------------------------------------- keys & media keys
window.addEventListener('keydown', (e) => {
  if (mode() !== 'music' || typing(e.target)) return;
  if (e.code === 'Space') { e.preventDefault(); if (state.index >= 0) toggle(); }
  else if (e.code === 'KeyB') setSpatial(!engine.spatial);
  else if (e.code === 'KeyH') toggleTracking();
  else if (e.code === 'KeyC' && tracker.running) tracker.recenter();
  else if (e.code === 'ArrowRight' || e.code === 'ArrowLeft') {     // wherever the focus is
    e.preventDefault();
    seekBy(e.code === 'ArrowRight' ? 5 : -5);
  }
});
function claimMediaSession() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.setActionHandler('play', play);
  navigator.mediaSession.setActionHandler('pause', () => pause());
  navigator.mediaSession.setActionHandler('previoustrack', () => load(state.index - 1, true));
  navigator.mediaSession.setActionHandler('nexttrack', () => load(state.index + 1, true));
  // position: the OS media overlay, Bluetooth headphones, lock screens
  const handlers = {
    seekto: (d) => { if (state.index >= 0 && d.seekTime != null) seekTo(d.seekTime); },
    seekforward: (d) => { if (state.index >= 0) seekBy(d.seekOffset || 10); },
    seekbackward: (d) => { if (state.index >= 0) seekBy(-(d.seekOffset || 10)); },
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* not supported here */ }
  }
  const t = state.tracks[state.index];
  navigator.mediaSession.metadata = t ? new MediaMetadata({ title: t.title, artist: t.artist || '', album: 'Spatial' }) : null;
  updatePosition();
}

// the other panel took over: stop, free the CPU, give it the media keys
window.addEventListener('spatial:mode', async (e) => {
  if (e.detail === 'music') { claimMediaSession(); return; }
  if (tracker.running) tracker.stop();
  if (!audio.paused) await pause();
  setTimeout(() => { if (audio.paused) engine.suspend(); }, 200);
});

// ---------------------------------------------------------------- field view
// A quiet top-down view of the virtual sound field. It is decorative only and
// reads nothing from the audio.
const canvas = $('field');
const g = canvas.getContext('2d');
const field = { mix: 1, target: 1, amount: 1, yaw: 0, t0: performance.now() };

function resize() {
  const r = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
}
new ResizeObserver(resize).observe(canvas);

function draw(now) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.46;
  field.mix += (field.target - field.mix) * 0.08;
  const mix = field.mix, playing = !audio.paused;
  g.clearRect(0, 0, w, h);

  // guide rings
  g.lineWidth = 1;
  for (const k of [0.36, 0.68, 1]) {
    g.strokeStyle = `rgba(233,231,228,${0.05 + 0.02 * mix})`;
    g.beginPath(); g.arc(cx, cy, R * k, 0, Math.PI * 2); g.stroke();
  }

  // slow expanding wave fronts while playing in spatial mode
  if (playing && mix > 0.01) {
    const period = 3200;
    for (let i = 0; i < 3; i++) {
      const p = (((now - field.t0) / period) + i / 3) % 1;
      g.strokeStyle = `rgba(185,198,255,${(1 - p) * 0.16 * mix * Math.min(1, 0.35 + field.amount * 0.65)})`;
      g.beginPath(); g.arc(cx, cy, R * (0.12 + p * 0.88), 0, Math.PI * 2); g.stroke();
    }
  }

  // virtual speakers (az: + = left, 0 = front/up)
  if (state.layout) {
    for (const s of state.layout) {
      const a = (s.az * Math.PI) / 180, el = (s.el * Math.PI) / 180;
      const front = s.role === 'front';
      const rr = R * (front ? 0.68 : 0.68 + 0.32 * Math.min(1, s.gain * 3)) * Math.cos(el) ** 0.6;
      const x = cx - Math.sin(a) * rr, y = cy - Math.cos(a) * rr;
      const alpha = front ? 0.9 : (0.25 + 0.5 * s.gain / 0.3) * Math.min(1, field.amount);
      g.globalAlpha = Math.max(0, alpha * mix);
      if (front) {
        g.fillStyle = '#e9e7e4';
        g.beginPath(); g.arc(x, y, 4.5, 0, Math.PI * 2); g.fill();
      } else {
        g.strokeStyle = s.role === 'top' ? '#b9c6ff' : '#e9e7e4';
        g.beginPath(); g.arc(x, y, s.role === 'top' ? 3.2 : 4, 0, Math.PI * 2); g.stroke();
        if (s.role === 'top') { g.beginPath(); g.arc(x, y, 7, 0, Math.PI * 2); g.globalAlpha *= 0.4; g.stroke(); }
      }
      g.globalAlpha = 1;
    }
  }

  // listener
  g.fillStyle = '#e9e7e4';
  // the head turns, the stage stays where it is
  g.beginPath(); g.arc(cx, cy, 7.5, 0, Math.PI * 2); g.fill();
  g.save();
  g.translate(cx, cy);
  g.rotate((-field.yaw * Math.PI) / 180);
  g.globalAlpha = 0.55;
  g.beginPath(); g.moveTo(-3.5, -12); g.lineTo(0, -16.5); g.lineTo(3.5, -12); g.closePath(); g.fill();
  g.restore();
  g.globalAlpha = 1;
  // headphone-only view when bypassed: sound sits at the ears
  if (mix < 0.99) {
    g.globalAlpha = 1 - mix;
    g.fillStyle = '#86868e';
    for (const sx of [-1, 1]) { g.beginPath(); g.arc(cx + sx * 15, cy, 3, 0, Math.PI * 2); g.fill(); }
    g.globalAlpha = 1;
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

// ---------------------------------------------------------------- restore settings
setAmount(saved.amount);
setSpatial(saved.spatial);
field.mix = field.target;                    // no fade-in animation on start
