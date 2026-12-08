// Video panel: a film player with film spatial audio (cinema-engine.js).
//
// Opening a file: the browser plays it directly when it can (MP4, WebM, MKV
// with H.264 / HEVC / VP9 / AV1 and AAC / Opus / FLAC / MP3; HDR10 / HLG
// shown as HDR on an HDR display, tone-mapped by the browser otherwise).
// When it cannot - no picture, or no sound (AC-3, E-AC-3 / Atmos, TrueHD,
// DTS) - or when embedded subtitles / another audio track are wanted, the
// file goes to the local server, which prepares a playable copy with FFmpeg
// (media.js).
//
// A folder (dropped or chosen) becomes a playlist in natural order; subtitle
// files in it (SRT, VTT, SMI, ASS, any common text encoding) are paired with
// their film by name or episode number (library.js) and kept across a
// conversion by the server.
import { CinemaEngine } from './cinema-engine.js';
import { HeadTracker } from './headtrack.js';
import { typing } from './keys.js';
import { HRTF_KEY, HRTF_TEXT, HRTF_TIP, TRACK_TEXT, fmt, mode, setFill } from './labels.js';
import { VIDEO_EXT, buildPlaylist, langName, readDrop, subtitleTracks } from './library.js';
import { sniff } from './sniff.js';
import { LiveStream } from './stream.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const engine = new CinemaEngine(video);
const KEY = { room: 'spatial.v.room', mode: 'spatial.v.mode', dialog: 'spatial.v.dialog', night: 'spatial.v.night', vol: 'spatial.v.vol' };

const ui = {
  screen: $('screen'), empty: $('v-empty'), open: $('v-open'), file: $('v-file'),
  msg: $('v-msg'), msgText: $('v-msg-text'), msgBar: $('v-msg-bar'), msgCancel: $('v-msg-cancel'),
  bar: $('v-bar'), seek: $('v-seek'), play: $('v-play'), back: $('v-back'), fwd: $('v-fwd'),
  cur: $('v-cur'), dur: $('v-dur'), vol: $('v-vol'), sub: $('v-sub'), audio: $('v-audio'),
  pip: $('v-pip'), open2: $('v-open2'), full: $('v-full'), title: $('v-title'), badges: $('v-badges'), tracks: $('v-tracks'),
  controls: $('v-controls'), spatial: $('v-spatial'), original: $('v-original'),
  room: $('v-room'), roomV: $('v-room-v'), track: $('v-track'), trackLabel: $('v-track-label'),
  dialog: $('v-dialog'), night: $('v-night'), ears: $('v-ears'), hrtf: $('v-hrtf'), layout: $('v-layout'),
  drop: $('drop'), dropText: $('drop-text'), meta: $('meta'),
  folder: $('v-folder'), openDir: $('v-open-dir'), openDir2: $('v-open-dir2'),
  prev: $('v-prev'), next: $('v-next'), list: $('v-list'), listHead: $('v-list-head'),
  conv: $('v-conv'), osd: $('v-osd'), syncV: $('v-sync-v'), syncMinus: $('v-sync-minus'),
  syncPlus: $('v-sync-plus'), syncZero: $('v-sync-zero'),
  rate: $('v-rate'), chap: $('v-chap'), tip: $('v-tip'), subsize: $('v-subsize'),
  subBtn: $('v-subbtn'), subPanel: $('v-subpanel'), spSize: $('v-sp-size'), spSync: $('v-sp-sync'), spPos: $('v-sp-pos'),
};

const state = {
  file: null, url: null, media: null, probe: null, plan: null, subs: [], seeking: false,
  can: null, server: null, op: 0, hdr: null, info: '', opening: false, reencode: false, burn: null,
  checked: false, playingSince: 0,
  list: [], idx: -1,          // playlist: [{file, name, subs: File[]}]
  ext: [],                    // this film's subtitle files as WebVTT: [{label, lang, url}]
  subPref: localStorage.getItem('spatial.v.sub') || '',   // language last chosen ('off' = none)
  subDelay: 0,                // s added to every subtitle time (+ later, - earlier)
  audio: null,                // the audio track chosen for the server's copy
  live: null,                 // LiveStream: playing while FFmpeg converts
  watch: 0, restartTo: null, restarting: false,
  chapters: [],               // [{t, title}] from the file's header or FFmpeg's probe
  resumed: 0,                 // where this film was taken up again (shown once it plays)
};

// ---------------------------------------------------------------- what this browser / machine can do
const ms = (t) => !!(window.MediaSource && MediaSource.isTypeSupported(t));
function browserCaps() {
  return {
    h264_10: ms('video/mp4; codecs="avc1.6E0028"'),       // High 10
    h264_444: ms('video/mp4; codecs="avc1.F40028"'),      // High 4:4:4
    hevc: ms('video/mp4; codecs="hvc1.1.6.L120.90"'),
    hevc10: ms('video/mp4; codecs="hvc1.2.4.L120.90"'),
    av1: ms('video/mp4; codecs="av01.0.08M.08"'),
    av110: ms('video/mp4; codecs="av01.0.08M.10"'),
    vp9: ms('video/mp4; codecs="vp09.00.40.08"'),
    vp910: ms('video/mp4; codecs="vp09.02.40.10"'),
    hdrDisplay: matchMedia('(dynamic-range: high)').matches,
  };
}
// asked again until FFmpeg is there (it may be installed while the page is open)
async function serverCaps() {
  if (state.server && state.server.ffmpeg) return state.server;
  try { state.server = await (await fetch('/api/caps', { cache: 'no-store' })).json(); } catch { state.server = { ffmpeg: false }; }
  return state.server;
}

// ---------------------------------------------------------------- engine
let engineInfo = null;
async function ensureEngine() {
  if (engineInfo) return engineInfo;
  engineInfo = await engine.init();
  buildHrtfPicker(engineInfo);
  return engineInfo;
}
engine.onLayout = () => showInfo();

// ---------------------------------------------------------------- transport (click-free, as in the music player)
let transportOp = 0;
async function play() {
  if (mode() !== 'video') return;     // e.g. a conversion that finished after leaving the tab
  transportOp++;
  try {
    await ensureEngine();
    // a context made without a click (the page reopened on this tab) starts
    // suspended and resume() then waits for one: never play the film silently
    const running = await Promise.race([engine.resume().then(() => true), new Promise((r) => setTimeout(() => r(false), 400))]);
    if (!running) { needClick(); return; }
    if (!video.paused) { engine.fadeIn(); return; }
    await engine.hold();
    await video.play();
    engine.open();
  } catch (err) {
    engine.fadeIn();
    if (err && err.name !== 'AbortError') {
      console.error(err);
      if (err.name === 'NotAllowedError') needClick();          // autoplay with sound refused
      else if (state.file && !video.error) message(`재생하지 못했습니다: ${err.message || err}`);
    }
  }
}
function needClick() {
  message('화면을 누르면 소리와 함께 재생합니다');
  ui.msg.classList.add('click');
  ui.msg.onclick = () => { message(''); play(); };
}
async function pause() {
  const op = ++transportOp;
  await engine.fadeOut();
  if (op === transportOp) video.pause();
}
let seekTarget = null;
async function seekTo(t) {
  t = Math.max(0, Math.min(t, video.duration || 0));
  if (video.paused) { video.currentTime = t; updatePosition(t); return; }
  const busy = seekTarget !== null;
  seekTarget = t;
  updatePosition(t);
  if (busy) return;
  try {
    await engine.fadeOut();
    await engine.hold();
    video.currentTime = seekTarget;
  } finally {
    seekTarget = null;
  }
  engine.open();
}
const seekBy = (d) => seekTo((seekTarget ?? video.currentTime) + d);
const toggle = () => (video.paused ? play() : pause());

// ---------------------------------------------------------------- opening a film
function message(text, progress = null, cancel = false) {
  ui.msg.classList.remove('click');
  ui.msg.onclick = null;
  ui.msg.hidden = !text;
  ui.msgText.textContent = text || '';
  ui.msgBar.parentElement.hidden = progress === null;
  ui.msgBar.style.width = `${Math.round((progress || 0) * 100)}%`;
  ui.msgCancel.hidden = !cancel;
}

function clearSubs() {
  // the blob URLs belong to state.ext (freed when the film changes): tracks come and go, files stay
  for (const t of [...video.querySelectorAll('track')]) t.remove();
  state.subs = [];
  renderSubs();
}

/** Films and subtitle files (a drop, a folder, a file choice): a playlist, or subtitles for the film playing. */
async function openFiles(files) {
  const { list, loose } = buildPlaylist(files);
  if (!list.length) {
    if (!loose.length) { if (files.length) message('영상이나 자막 파일이 없습니다'); return; }
    if (!state.file) { message('자막만 있습니다. 영상과 함께 놓아 주세요'); return; }
    await readSubs(loose, state.list[state.idx]?.name || '', true);
    attachSubs(serverSubs);
    return;
  }
  if (list.length === 1) list[0].subs.push(...loose);   // one film: everything else is its subtitles
  state.list = list;
  setSubDelay(0, false);                                 // a delay set for another release does not carry
  await playItem(0);
}

async function playItem(i) {
  const item = state.list[i];
  if (!item) return;
  state.idx = i;
  renderList();
  await load(item.file, item.subs);
}

/** Subtitle files -> WebVTT tracks (state.ext); `add` keeps the ones there. */
async function readSubs(files, film, add = false) {
  const out = [];
  for (const f of files) {
    try {
      for (const t of subtitleTracks(f.name, await f.arrayBuffer(), film)) {
        if (!t.vtt.includes('-->')) continue;
        out.push({ label: t.label, lang: t.lang, url: URL.createObjectURL(new Blob([t.vtt], { type: 'text/vtt' })) });
      }
    } catch (err) { console.warn('subtitle', f.name, err); }
  }
  if (!add) { for (const e of state.ext) URL.revokeObjectURL(e.url); state.ext = []; }
  // the same label twice (two English files): number them
  for (const e of out) {
    const n = [...state.ext, ...out.slice(0, out.indexOf(e))].filter((x) => x.label === e.label || x.label.startsWith(`${e.label} (`)).length;
    if (n) e.label = `${e.label} (${n + 1})`;
  }
  state.ext.push(...out);
}

async function load(file, subFiles = []) {
  saveResume(true);                       // where the film before stopped
  resumeFor = null;                       // nothing kept until this one plays
  const op = ++state.op;
  await engine.fadeOut();
  video.pause();
  dropLive();
  if (upload) { upload.abort(); upload = null; }
  if (state.media) fetch(`/api/media/${state.media}`, { method: 'DELETE' }).catch(() => {});
  if (state.url) URL.revokeObjectURL(state.url);
  Object.assign(state, {
    file, media: null, probe: null, plan: null, hdr: null, reencode: false, burn: null, checked: false, audio: null,
    url: URL.createObjectURL(file),
  });
  recovery.at = -1;
  recovery.n = 0;
  serverSubs = [];
  state.chapters = [];
  renderChapters();
  const resume = resumeOf(file);
  state.resumed = resume;
  clearSubs();
  await readSubs(subFiles, file.name.replace(/\.[^.]+$/, ''));
  if (op !== state.op) return;
  ui.audio.hidden = true;
  ui.title.textContent = file.name.replace(/\.[^.]+$/, '');
  document.title = `${ui.title.textContent} · Spatial`;
  if (mode() === 'video') claimMediaSession();
  ui.empty.hidden = true;
  ui.badges.textContent = '';
  message('여는 중…');
  // codecs the browser would open but not decode (AC-3, DTS... plays silently): straight to FFmpeg,
  // without a second of silent playing to find out
  state.can = state.can || browserCaps();
  const sn = await sniff(file, state.can);
  if (op !== state.op) return;
  if (sn && sn.chapters.length) state.chapters = sn.chapters;
  if (sn && (sn.badAudio || sn.badVideo) && (await serverCaps()).ffmpeg) {
    await viaServer(sn.badVideo ? `브라우저가 이 영상(${sn.badVideo})을 디코딩하지 못해 FFmpeg로 재생합니다`
      : `브라우저가 이 소리(${sn.badAudio})를 디코딩하지 못해 FFmpeg로 재생합니다`, op, { at: resume });
    return;
  }
  const ok = await tryDirect(state.url, op);
  if (op !== state.op) return;
  if (ok === 'ok') {
    message('');
    if (resume) video.currentTime = resume;
    resumeFor = resumeKey(file);
    attachSubs();
    ui.tracks.hidden = !(await serverCaps()).ffmpeg;
    enable(true);
    showInfo();
    play();
    return;
  }
  // the browser cannot play it as it is: prepare it on the local server
  await viaServer(ok === 'no-video' ? '브라우저가 이 영상 코덱을 열지 못해 변환합니다' : '브라우저가 이 파일을 열지 못해 변환합니다', op);
}

// ---------------------------------------------------------------- errors during playback
// A stream can fail part-way: a damaged stretch of the file, or a stretch the
// browser's decoder rejects. Chrome then stops with a decode error and will
// not play that element again. Recover in steps instead of stopping silently:
//   1. open the same source again and continue past the spot; a seek decodes
//      from the keyframe before it, so the skips grow (2, 5, 10 s) until one
//      lands beyond the next keyframe;
//   2. a copy from FFmpeg (new container, same streams);
//   3. a copy with the picture decoded by FFmpeg (it conceals errors) and encoded afresh.
const recovery = { at: -1, n: 0 };
const SKIPS = [2, 5, 10];   // s
video.addEventListener('error', () => {
  if (state.opening || !state.file) return;
  recover(video.currentTime || 0, video.error);
});

async function recover(at, err) {
  const op = state.op;
  const what = err && err.code === 3 ? '디코딩 오류' : err && err.code === 2 ? '읽기 오류' : '재생 오류';
  console.warn(`playback error at ${at.toFixed(2)} s`, err && err.message);
  recovery.n = Math.abs(at - recovery.at) < 30 ? recovery.n + 1 : 1;
  recovery.at = at;
  const frames = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality().totalVideoFrames : 1;
  const never = !state.plan && frames === 0;         // the decoder rejects this stream: convert at once
  if (!never && !state.live && recovery.n <= SKIPS.length) {
    const skip = SKIPS[recovery.n - 1];
    message(`${fmt(at)}에서 ${what}가 나서 그 부분을 건너뜁니다…`);
    const url = state.plan ? `/api/media/${state.media}/play.mp4?${Date.now()}` : state.url;
    const r = await tryDirect(url, op);
    if (op !== state.op) return;
    if (r === 'ok') {
      video.currentTime = Math.min(at + skip, Math.max(0, (video.duration || at + skip) - 0.5));
      message('');
      play();
      return;
    }
  }
  if (!(await serverCaps()).ffmpeg) {
    message(`${fmt(at)}에서 ${what}가 났습니다. FFmpeg를 설치하면 변환해서 끝까지 재생합니다.`);
    return;
  }
  // a stream copy already failed there too: decode it with FFmpeg and encode afresh
  const reencode = !!state.plan;
  recovery.n = 0;
  if (never) { await viaServer('브라우저가 이 영상 코덱을 디코딩하지 못해 변환합니다', op, { at }); return; }
  await viaServer(reencode
    ? `${fmt(at)}에서 ${what}가 반복되어 영상을 FFmpeg로 다시 인코딩합니다 (하드웨어 인코더 사용)`
    : `${fmt(at)}에서 ${what}가 나서 FFmpeg로 다시 담아 재생합니다`, op, { reencode, at });
}

// resolves 'ok' | 'no-video' | 'error' (also when `stop` resolves first)
function tryDirect(url, op, stop = null) {
  return new Promise((resolve) => {
    const done = (r) => {
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onErr);
      clearTimeout(timer);
      state.opening = false;
      resolve(r);
    };
    const onMeta = () => done(video.videoWidth > 0 || !VIDEO_EXT.test(state.file.name) ? 'ok' : 'no-video');
    const onErr = () => done('error');
    const timer = setTimeout(() => done(op === state.op && video.readyState >= 1 ? 'ok' : 'error'), 15000);
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('error', onErr);
    if (stop) stop.then((why) => { if (why) done('error'); });
    state.opening = true;
    video.src = url;
    video.load();
  });
}

// Chrome plays a file whose audio codec it lacks (AC-3, E-AC-3, DTS, TrueHD,
// PCM in MKV...) without sound, and one whose picture it cannot decode
// (H.264 10-bit, 4:2:2 / 4:4:4...) as a black screen: the clock runs but
// nothing is decoded. After the first 1.2 s of real playback - whenever that
// is - look once, and let FFmpeg prepare a copy if something is missing.
video.addEventListener('playing', () => { state.playingSince = performance.now(); });
video.addEventListener('timeupdate', () => {
  if (state.checked || state.plan || !state.file || state.opening || video.paused) return;
  if (performance.now() - state.playingSince < 1200) return;
  state.checked = true;
  checkDecoding(state.op);
});
async function checkDecoding(op) {
  const noSound = video.webkitAudioDecodedByteCount === 0;
  const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
  const noPicture = VIDEO_EXT.test(state.file.name) && video.videoWidth > 0 && q && q.totalVideoFrames === 0;
  if (!noSound && !noPicture) return;
  if (!(await serverCaps()).ffmpeg) {
    message(noPicture ? '브라우저가 이 영상 코덱을 디코딩하지 못합니다. FFmpeg를 설치하면 변환해서 재생합니다.'
      : '브라우저가 이 오디오 코덱을 디코딩하지 못합니다(예: Dolby/DTS). FFmpeg를 설치하면 변환해서 재생합니다.');
    return;
  }
  const pr = await probeOnly(op).catch((err) => { message(`파일을 보내지 못했습니다: ${err.message || err}`); return null; });
  if (!pr || op !== state.op) return;
  if (noPicture || pr.audio.length) {
    await viaServer(noPicture ? '브라우저가 이 영상 코덱을 디코딩하지 못해 변환합니다'
      : `브라우저가 이 오디오(${pr.audio.map((a) => a.codec.toUpperCase()).join(', ')})를 디코딩하지 못해 변환합니다`, op, { probe: pr });
  }
}

let upload = null;
ui.msgCancel.addEventListener('click', () => {
  state.op++;
  if (upload) { upload.abort(); upload = null; }
  if (state.media) fetch(`/api/media/${state.media}`, { method: 'DELETE' }).catch(() => {});
  state.media = null;
  message('');
});

/**
 * fetch, tried again when the connection drops on the way (the server never saw
 * the request: Windows now and then drops a new loopback connection under load).
 * An abort, or any answer from the server, is final.
 */
async function sureFetch(url, opts = {}, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      return await fetch(url, opts);
    } catch (err) {
      if (err.name === 'AbortError' || i + 1 >= tries) throw err;
      await new Promise((ok) => setTimeout(ok, 250 * (i + 1)));
    }
  }
}

// send the film to the local server, in slices, several at once; the server
// probes and converts from the first ones while the rest arrive
const SLICE = 4 << 20;
const AT_ONCE = 4;
let wantAt = null;            // where FFmpeg waits for bytes (from the server's status)
function sendFile(op) {
  const ctrl = new AbortController();
  upload = ctrl;
  const f = state.file;
  const n = Math.ceil(f.size / SLICE);
  const taken = new Uint8Array(n);
  let sentBytes = 0;
  let failed = null;
  wantAt = null;
  // the end first (Matroska's index, an MP4's moov), then from the start; where FFmpeg waits goes first
  const order = [...new Set([n - 1, 0, Math.max(0, n - 2), ...Array.from({ length: n }, (_, i) => i)])];
  const pick = () => {
    if (wantAt != null) {
      for (let i = Math.floor(wantAt / SLICE); i < n; i++) if (!taken[i]) return i;
    }
    return order.find((i) => !taken[i]) ?? -1;
  };
  const done = (async () => {
    const r = await sureFetch(`/api/media/new?name=${encodeURIComponent(f.name)}&size=${f.size}&slice=${SLICE}`,
      { method: 'POST', signal: ctrl.signal });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const { id } = await r.json();
    if (op === state.op) state.media = id;
    const worker = async () => {
      for (let i = pick(); i >= 0 && !failed; i = pick()) {
        taken[i] = 1;
        const body = f.slice(i * SLICE, Math.min(f.size, (i + 1) * SLICE));
        // a slice that fails on the way (a dropped connection) is sent again, a few times
        const x = await sureFetch(`/api/media/${id}/part?at=${i * SLICE}`, { method: 'PUT', body, signal: ctrl.signal });
        if (!x.ok) throw new Error(`HTTP ${x.status}`);
        const ack = await x.json().catch(() => ({}));
        if ('want' in ack) wantAt = ack.want;
        sentBytes += body.size;
      }
    };
    return { id, all: Promise.all(Array.from({ length: AT_ONCE }, worker)).catch((err) => { failed = err; throw err; }) };
  })();
  return { done, progress: () => sentBytes / f.size, ctrl };
}
async function probeOnly(op) {
  if (state.probe) return state.probe;
  const up = sendFile(op);
  const { id, all } = await up.done;
  all.then(() => { if (upload === up.ctrl) upload = null; }, (err) => {
    if (err.name !== 'AbortError' && op === state.op) message(`파일을 보내지 못했습니다: ${err.message || err}`);
  });
  // the server answers once it has read the film's start (or all of it, for an MP4 with its index last)
  const ask = fetch(`/api/media/${id}/probe`, { signal: up.ctrl.signal }).then((r) => r.json());
  for (let r = null; !r;) {
    r = await Promise.race([ask, new Promise((res) => setTimeout(() => res(null), 200))]);
    if (op !== state.op) return null;
    if (!r) message('FFmpeg로 보내는 중 (이 컴퓨터 안에서만)…', up.progress(), true);
    else { state.media = r.id; state.probe = r.probe; }
  }
  return state.probe;
}

async function viaServer(why, op, { probe = null, audio = state.audio, reencode = state.reencode, at = null, burn = state.burn } = {}) {
  const caps = await serverCaps();
  if (!caps.ffmpeg) {
    message('이 파일은 브라우저가 직접 열 수 없습니다. FFmpeg를 설치하면 변환해서 재생합니다.');
    return;
  }
  try {
    message(why, 0, true);
    const pr = probe || await probeOnly(op);
    if (!pr || op !== state.op) return;
    if (!state.chapters.length && pr.chapters && pr.chapters.length) { state.chapters = pr.chapters; renderChapters(); }
    const from = at ?? (video.currentTime || 0);
    await engine.fadeOut();
    video.pause();
    dropLive();
    const st = await startRun(op, { audio, reencode, burn, at: from }, why);
    if (!st) return;
    if (st.state === 'error' || st.state === 'cancelled' || !st.run) {
      message(`변환하지 못했습니다: ${st.message || st.state}`);
      return;
    }
    Object.assign(state, { plan: st.plan, reencode, burn: st.plan.burn ?? null, audio, checked: true });
    let r;
    if (LiveStream.supported(st.run.mime)) {
      // play from the first fragments while FFmpeg goes on
      state.live = new LiveStream(video, {
        id: state.media, mime: st.run.mime, duration: pr.duration || 0, run: st.run, onFar: restartAt,
      });
      // FFmpeg failing before its first fragment ends the wait (not the 15 s timeout)
      let watching = true;
      const failed = (async () => {
        while (watching && op === state.op) {
          await new Promise((res) => setTimeout(res, 150));
          const s2 = await status().catch(() => null);
          if (s2 && (s2.state === 'error' || s2.state === 'cancelled')) return s2;
          if (s2 && s2.run && s2.run.frags > 0) return null;
        }
        return null;
      })();
      r = await tryDirect(state.live.url, op, failed);
      watching = false;
      if (r !== 'ok' && op === state.op) {
        const s2 = await failed;
        if (s2) { message(`변환하지 못했습니다: ${s2.message || s2.state}`); return; }
      }
    } else {
      // this browser cannot be fed this type piece by piece: the whole file first
      const done = await waitDone(op);
      if (!done) return;
      r = await tryDirect(`/api/media/${state.media}/play.mp4?${Date.now()}`, op);
    }
    if (op !== state.op) return;
    if (r !== 'ok') { message('변환한 파일도 열지 못했습니다'); return; }
    message('');
    serverSubs = st.subs;
    attachSubs(st.subs);
    renderAudioTracks();
    ui.tracks.hidden = true;
    enable(true);
    showInfo();
    if (from > 3) video.currentTime = from;      // a run from the start: no seek (it would start another)
    resumeFor = resumeKey(state.file);
    play();
    watchRun(op);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    console.error(err);
    message(`준비하지 못했습니다: ${err.message || err}`);
  }
}

async function status() {
  const st = await (await sureFetch(`/api/media/${state.media}/status`, { cache: 'no-store' })).json();
  wantAt = st.want ?? null;           // steers the upload to where FFmpeg reads
  return st;
}

/**
 * Starts a run on the server; resolves with it as soon as it exists (a stream
 * the page can join: /live waits for FFmpeg's first fragment), or once its
 * output is complete or failed (a type that is played whole).
 */
async function startRun(op, opts, why) {
  const p = await sureFetch(`/api/media/${state.media}/prepare`, {
    method: 'POST', body: JSON.stringify({ ...opts, can: state.can }),
  }).then((r) => r.json()).catch(() => ({}));
  if (op !== state.op) return null;
  if (p.run && LiveStream.supported(p.run.mime)) return { ...p, subs: [] };
  for (;;) {
    await new Promise((r) => setTimeout(r, 120));
    if (op !== state.op) return null;
    const st = await status();
    if (st.state === 'error' || st.state === 'cancelled' || st.state === 'done' || (st.run && st.run.frags > 0)) return st;
    if (why) {
      const plan = st.plan ? ` · 영상 ${st.plan.video === 'copy' ? '그대로' : st.plan.video}, 소리 ${st.plan.audio === 'copy' ? '그대로' : st.plan.audio}` : '';
      message(`FFmpeg로 준비하는 중${plan}`, null, true);
    }
  }
}

async function waitDone(op) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 400));
    if (op !== state.op) return false;
    const st = await status();
    if (st.state === 'done') return true;
    if (st.state !== 'running') { message(`변환하지 못했습니다: ${st.message || st.state}`); return false; }
    message('FFmpeg로 준비하는 중 (이 형식은 다 만든 뒤 재생합니다)', st.progress, true);
  }
}

/** Follows the conversion: how far it is (for seeks and the seek bar), and the subtitles once out. */
async function watchRun(op) {
  const w = ++state.watch;
  let subs = serverSubs.length > 0;
  while (w === state.watch && op === state.op) {
    const st = await status().catch(() => null);
    if (w !== state.watch || op !== state.op) return;
    if (st) {
      if (state.live) state.live.update(st.run);
      if (!subs && st.subsReady) {
        subs = true;
        if (st.subs.length) { serverSubs = st.subs; attachSubs(st.subs); }
      }
      showConverted(st);
      if (st.state !== 'running' && subs) return;
    }
    await new Promise((r) => setTimeout(r, 700));
  }
}

/** The part FFmpeg has written, as a lighter stretch on the seek bar. */
function showConverted(st) {
  const d = video.duration;
  const r = st && st.run;
  const on = state.live && r && st.state === 'running' && d > 0 && isFinite(d);
  ui.conv.hidden = !on;
  if (!on) return;
  const a = Math.max(0, r.start || 0) / d;
  const b = Math.min(1, (r.upTo ?? r.start) / d);
  ui.conv.style.left = `${a * 100}%`;
  ui.conv.style.width = `${Math.max(0, b - a) * 100}%`;
  ui.conv.title = `FFmpeg 변환: ${fmt(r.upTo ?? 0)}까지`;
}

/** A seek past what FFmpeg has written: convert from there instead of waiting for it. */
async function restartAt(t) {
  state.restartTo = t;
  if (state.restarting) return;
  state.restarting = true;
  const op = state.op;
  try {
    while (state.restartTo != null && op === state.op && state.live) {
      const to = state.restartTo;
      state.restartTo = null;
      const live = state.live;
      message(`${fmt(to)}부터 변환합니다…`);
      const st = await startRun(op, { audio: state.audio, reencode: state.reencode, burn: state.burn, at: to });
      if (!st || op !== state.op || state.live !== live) return;
      if (!st.run) { message(`변환하지 못했습니다: ${st.message || st.state}`); return; }
      message('');
      live.join(st.run, to);
      watchRun(op);
    }
  } finally {
    state.restarting = false;
  }
}

function dropLive() {
  state.watch++;
  if (state.live) { state.live.destroy(); state.live = null; }
  if (ui.conv) ui.conv.hidden = true;
}

ui.tracks.addEventListener('click', () => viaServer('내장 자막과 오디오 트랙을 꺼내는 중', state.op));

// ---------------------------------------------------------------- subtitles
function subLabel(s) {
  return [langName(s.lang), s.title, s.forced ? '강제' : ''].filter(Boolean).join(' · ') || `자막 ${s.k + 1}`;
}

let serverSubs = [];      // subtitles the server took out of the file

/**
 * Every subtitle of this film on the element: its files first, then the ones
 * from the server. Keeps the one showing; otherwise the language chosen last,
 * then Korean, then the browser's language, then a default / forced track.
 */
function attachSubs(server = serverSubs) {
  const showing = [...video.textTracks].find((t) => t.mode === 'showing');
  const keep = showing ? showing.label : null;
  clearSubs();
  for (const e of state.ext) addSubUrl(e.url, e.label, e.lang, false);
  for (const s of server) addSubUrl(`/api/media/${state.media}/sub/${s.k}.vtt`, subLabel(s), s.lang, false);
  const tracks = state.subs;
  let pick = keep ? tracks.findIndex((t) => t.label === keep) : -1;
  if (pick < 0 && state.subPref !== 'off') {
    for (const l of [state.subPref, 'ko', (navigator.language || '').slice(0, 2)]) {
      if (!l) continue;
      pick = tracks.findIndex((t) => langName(t.srclang) === langName(l));
      if (pick >= 0) break;
    }
    if (pick < 0 && state.ext.length) pick = 0;
    if (pick < 0) {
      const d = server.findIndex((s) => s.default || s.forced);
      if (d >= 0) pick = state.ext.length + d;
    }
  }
  chooseSub(pick);
}

// ---------------------------------------------------------------- subtitle timing
// Every cue keeps the times it came with; the delay moves them all, on any
// track (files, the server's), also on ones whose cues arrive later.
const cueTimes = new WeakMap();
function shiftCues(tt) {
  if (!tt || !tt.cues) return;
  for (const c of tt.cues) {
    let o = cueTimes.get(c);
    if (!o) { o = [c.startTime, c.endTime]; cueTimes.set(c, o); }
    const a = Math.max(0, o[0] + state.subDelay);
    const b = Math.max(a + 0.01, o[1] + state.subDelay);
    if (b >= c.endTime) { c.endTime = b; c.startTime = a; } else { c.startTime = a; c.endTime = b; }
  }
}
function setSubDelay(v, show = true) {
  state.subDelay = Math.round(Math.max(-600, Math.min(600, v)) * 10) / 10;
  for (const t of video.textTracks) shiftCues(t);
  const txt = state.subDelay === 0 ? '0.0' : `${state.subDelay > 0 ? '+' : ''}${state.subDelay.toFixed(1)}`;
  if (document.activeElement !== ui.syncV) ui.syncV.value = txt;
  ui.syncZero.disabled = state.subDelay === 0;
  ui.spSync.value = `${txt}초`;
  if (show) osd(state.subDelay === 0 ? '자막 싱크 원래대로'
    : `자막 ${txt}초 (${state.subDelay > 0 ? '늦게' : '빠르게'})`);
}
ui.syncMinus.addEventListener('click', (e) => setSubDelay(state.subDelay - (e.shiftKey ? 1 : 0.1)));
ui.syncPlus.addEventListener('click', (e) => setSubDelay(state.subDelay + (e.shiftKey ? 1 : 0.1)));
ui.syncZero.addEventListener('click', () => setSubDelay(0));
ui.syncV.addEventListener('change', () => {
  const v = Number(ui.syncV.value.replace(',', '.').replace(/[^\d.+-]/g, ''));
  setSubDelay(Number.isFinite(v) ? v : state.subDelay);
  ui.syncV.blur();
});
ui.syncV.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    setSubDelay(state.subDelay + (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 1 : 0.1));
  } else if (e.key === 'Escape') { setSubDelay(state.subDelay, false); ui.syncV.blur(); }
});

let osdTimer = 0;
function osd(text, ms = 1400) {
  ui.osd.textContent = text;
  ui.osd.classList.add('show');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => ui.osd.classList.remove('show'), ms);
}

function addSubUrl(url, label, lang, select) {
  const t = document.createElement('track');
  t.addEventListener('load', () => shiftCues(t.track));
  t.kind = 'subtitles';
  t.label = label;
  t.srclang = lang || '';
  t.src = url;
  video.append(t);
  state.subs.push(t);
  renderSubs();
  if (select) chooseSub(state.subs.length - 1);
}

function renderSubs() {
  ui.sub.replaceChildren(new Option('자막 없음', ''));
  state.subs.forEach((t, i) => ui.sub.append(new Option(t.label, String(i))));
  const images = ((state.probe && state.probe.subs) || []).filter((x) => x.image);
  for (const x of images) ui.sub.append(new Option(`${subLabel(x)} (${x.codec === 'hdmv_pgs_subtitle' ? 'PGS' : 'DVD'}, 화면에 입혀 변환)`, `b${x.k}`));
  ui.sub.disabled = ui.sub.options.length < 2;
  const on = [...video.textTracks].findIndex((t) => t.mode === 'showing');
  ui.sub.value = state.burn != null ? `b${state.burn}` : on >= 0 ? String(on) : '';
}

function chooseSub(i) {
  [...video.textTracks].forEach((t, k) => { t.mode = k === i ? 'showing' : 'disabled'; });
  ui.sub.value = i >= 0 ? String(i) : state.burn != null ? `b${state.burn}` : '';
}
ui.sub.addEventListener('change', () => {
  const v = ui.sub.value;
  if (v.startsWith('b')) {
    chooseSub(-1);
    ui.sub.value = v;
    viaServer('그림 자막을 화면에 입혀 다시 인코딩합니다', state.op, { burn: Number(v.slice(1)) });
    return;
  }
  if (state.burn != null) {          // drop the drawn-in subtitle: a plain copy again
    viaServer('입힌 자막을 빼고 다시 준비합니다', state.op, { burn: null, reencode: false });
  }
  chooseSub(v === '' ? -1 : Number(v));
  rememberSub();
});
function rememberSub() {
  const t = [...video.textTracks].find((x) => x.mode === 'showing');
  state.subPref = t ? t.language || state.subPref : 'off';
  localStorage.setItem('spatial.v.sub', state.subPref);
}

// ---------------------------------------------------------------- playlist (a folder)
function renderList() {
  const many = state.list.length > 1;
  ui.list.hidden = !many;
  ui.listHead.hidden = !many;
  ui.prev.hidden = !many;
  ui.next.hidden = !many;
  ui.prev.disabled = state.idx <= 0;
  ui.next.disabled = state.idx >= state.list.length - 1;
  if (many) ui.listHead.querySelector('span').textContent = `${state.idx + 1} / ${state.list.length}`;
  ui.list.replaceChildren(...state.list.map((it, i) => {
    const li = document.createElement('li');
    li.className = i === state.idx ? 'cur' : '';
    const n = document.createElement('span'); n.className = 'n'; n.textContent = String(i + 1);
    const t = document.createElement('span'); t.className = 't'; t.textContent = it.name; t.title = it.file.path || it.file.webkitRelativePath || it.file.name;
    const s = document.createElement('span'); s.className = 's';
    s.textContent = it.subs.length ? `자막 ${it.subs.length}` : '';
    li.append(n, t, s);
    li.addEventListener('click', () => { if (i !== state.idx) playItem(i); else if (video.paused) play(); });
    return li;
  }));
  const cur = ui.list.children[state.idx];
  if (cur && many) cur.scrollIntoView({ block: 'nearest' });
}
const step = (d) => { const i = state.idx + d; if (i >= 0 && i < state.list.length) playItem(i); };
ui.prev.addEventListener('click', () => step(-1));
ui.next.addEventListener('click', () => step(1));
video.addEventListener('ended', () => {
  saveResume(true);                       // watched to the end: nothing to take up again
  if (mode() === 'video' && state.idx < state.list.length - 1) step(1);
});

// ---------------------------------------------------------------- audio tracks (server)
function renderAudioTracks() {
  const list = (state.probe && state.probe.audio) || [];
  ui.audio.hidden = list.length < 2;
  ui.audio.replaceChildren(...list.map((a) => {
    const ch = a.channels === 8 ? '7.1' : a.channels === 6 ? '5.1' : a.channels === 2 ? '스테레오' : `${a.channels}ch`;
    return new Option([langName(a.lang), a.title, `${a.codec.toUpperCase()} ${ch}`].filter(Boolean).join(' · '), String(a.k));
  }));
  if (state.plan) ui.audio.value = String(state.plan.audioTrack);
}
ui.audio.addEventListener('change', () => viaServer('오디오 트랙을 바꾸는 중', state.op,
  { probe: state.probe, audio: Number(ui.audio.value) }));

// ---------------------------------------------------------------- info
async function detectHdr() {
  // the transfer function of the decoded picture (WebCodecs): PQ = HDR10 / Dolby Vision base, HLG
  if (!('VideoFrame' in window) || !video.videoWidth) return null;
  try {
    const f = new VideoFrame(video);
    const tr = f.colorSpace && f.colorSpace.transfer;
    f.close();
    return tr === 'pq' ? 'HDR10' : tr === 'hlg' ? 'HLG' : null;
  } catch { return null; }
}

function codecName(v) {
  const n = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', vp8: 'VP8', mpeg2video: 'MPEG-2', vc1: 'VC-1', mpeg4: 'MPEG-4' };
  return n[v] || (v || '').toUpperCase();
}

function showInfo() {
  const b = [];
  if (video.videoWidth) b.push(`${video.videoWidth}×${video.videoHeight}`);
  const pv = state.probe && state.probe.video;
  if (pv) b.push(`${codecName(pv.codec)}${pv.bits > 8 ? ` ${pv.bits}-bit` : ''}`);
  const hdr = (state.plan && state.plan.hdr) || state.hdr || (pv && !state.plan && pv.hdr);
  if (pv && pv.dolbyVision) b.push('Dolby Vision');
  if (hdr) b.push(state.can && state.can.hdrDisplay ? `${hdr} · HDR 화면` : `${hdr} → SDR 톤 매핑`);
  const lay = state.file && engine.channels ? engine.layoutInfo() : null;
  if (lay) b.push(lay.upmix ? '스테레오 → 영화 업믹스' : `${lay.name} 채널`);
  if (state.plan) b.push(`FFmpeg: 영상 ${state.plan.video === 'copy' ? '그대로' : '재인코딩'}, 소리 ${state.plan.audio === 'copy' ? '그대로' : state.plan.audio}`);
  ui.badges.replaceChildren(...b.map((t) => Object.assign(document.createElement('span'), { textContent: t })));
  if (lay) {
    ui.layout.textContent = lay.upmix
      ? '대사는 가운데 스피커로, 음악·효과는 앞쪽에, 잔향과 분위기는 옆·뒤·위 스피커로 나눠 가상 7.1.4 영화관에서 재생합니다.'
      : `${lay.name} 채널을 각자의 가상 스피커(7.1.4 배치)에서 재생합니다. LFE는 +10 dB로 120 Hz 아래만 더합니다.`;
  }
  if (mode() === 'video') ui.meta.textContent = '48 kHz · 가상 7.1.4 · 헤드폰 권장';
}
video.addEventListener('loadeddata', async () => {
  state.hdr = await detectHdr();
  showInfo();
});

// ---------------------------------------------------------------- controls
function enable(on) {
  [ui.play, ui.seek, ui.back, ui.fwd, ui.full].forEach((el) => { el.disabled = !on; });
  ui.pip.disabled = !on || !document.pictureInPictureEnabled;
}

ui.play.addEventListener('click', toggle);
ui.back.addEventListener('click', () => seekBy(-10));
ui.fwd.addEventListener('click', () => seekBy(10));
video.addEventListener('click', toggle);
video.addEventListener('dblclick', () => toggleFull());
video.addEventListener('play', () => { ui.screen.classList.add('playing'); setPlaying('playing'); updatePosition(); });
video.addEventListener('pause', () => { ui.screen.classList.remove('playing'); setPlaying('paused'); updatePosition(); wake(); });
video.addEventListener('loadedmetadata', () => { ui.dur.textContent = fmt(video.duration); updatePosition(); renderChapters(); });
video.addEventListener('playing', () => {
  if (!state.resumed) return;
  osd(`이어서 재생 ${fmt(state.resumed)} · 처음부터: Home`, 3500);
  state.resumed = 0;
});
video.addEventListener('seeked', () => { if (seekTarget === null) updatePosition(); });
video.addEventListener('timeupdate', () => {
  saveResume();
  if (state.seeking || !video.duration) return;
  ui.seek.value = Math.round((video.currentTime / video.duration) * 1000);
  setFill(ui.seek);
  ui.cur.textContent = fmt(video.currentTime);
});
ui.seek.addEventListener('input', () => {
  state.seeking = true;
  setFill(ui.seek);
  ui.cur.textContent = fmt((ui.seek.value / 1000) * (video.duration || 0));
});
ui.seek.addEventListener('change', () => {
  if (video.duration) seekTo((ui.seek.value / 1000) * video.duration);
  state.seeking = false;
});
function setVolume(v, show = false) {
  ui.vol.value = String(Math.round(Math.max(0, Math.min(100, v))));
  video.volume = Number(ui.vol.value) / 100;
  video.muted = false;
  setFill(ui.vol);
  localStorage.setItem(KEY.vol, ui.vol.value);
  if (show) osd(`음량 ${ui.vol.value}%`);
}
ui.vol.addEventListener('input', () => setVolume(Number(ui.vol.value)));
// the wheel over the picture changes the volume (as in most desktop players)
ui.screen.addEventListener('wheel', (e) => {
  if (!state.file || e.target instanceof HTMLSelectElement || e.ctrlKey) return;
  e.preventDefault();
  setVolume(Number(ui.vol.value) + (e.deltaY < 0 ? 5 : -5), true);
}, { passive: false });
video.addEventListener('volumechange', () => ui.screen.classList.toggle('muted', video.muted || video.volume === 0));

function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen();
  else ui.screen.requestFullscreen().catch(() => {});
}
ui.full.addEventListener('click', toggleFull);
ui.pip.addEventListener('click', () => {
  if (document.pictureInPictureElement) document.exitPictureInPicture();
  else video.requestPictureInPicture().catch(() => {});
});

// controls fade out while the film plays and the mouse rests
let idle = 0;
function wake() {
  ui.screen.classList.remove('idle');
  clearTimeout(idle);
  idle = setTimeout(() => { if (!video.paused && ui.subPanel.hidden) ui.screen.classList.add('idle'); }, 2500);
}
ui.screen.addEventListener('mousemove', wake);
ui.screen.addEventListener('mouseleave', () => { if (!video.paused && ui.subPanel.hidden) ui.screen.classList.add('idle'); });

// ---------------------------------------------------------------- spatial settings
function setSpatial(on) {
  engine.setSpatial(on);
  ui.spatial.classList.toggle('on', on);
  ui.original.classList.toggle('on', !on);
  ui.spatial.setAttribute('aria-pressed', String(on));
  ui.original.setAttribute('aria-pressed', String(!on));
  ui.controls.classList.toggle('bypass', !on);
  localStorage.setItem(KEY.mode, on ? 'spatial' : 'original');
}
ui.spatial.addEventListener('click', () => setSpatial(true));
ui.original.addEventListener('click', () => setSpatial(false));

function setRoom(v) {
  ui.room.value = String(v);
  ui.roomV.textContent = String(v);
  setFill(ui.room);
  engine.setRoom(v / 100);
}
ui.room.addEventListener('input', () => setRoom(Number(ui.room.value)));
ui.room.addEventListener('change', () => localStorage.setItem(KEY.room, ui.room.value));

function markSeg(seg, v) {
  for (const b of seg.children) {
    const on = b.dataset.v === v;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
}
function setDialog(v) {
  engine.setDialog(v);
  markSeg(ui.dialog, engine.dialog);
  localStorage.setItem(KEY.dialog, engine.dialog);
}
function setNight(on) {
  engine.setNight(on);
  markSeg(ui.night, on ? 'on' : 'off');
  localStorage.setItem(KEY.night, on ? 'on' : 'off');
}
ui.dialog.addEventListener('click', (e) => { if (e.target.dataset.v) setDialog(e.target.dataset.v); });
ui.night.addEventListener('click', (e) => { if (e.target.dataset.v) setNight(e.target.dataset.v === 'on'); });

// ears (HRTF), shared with the music player
function buildHrtfPicker(info) {
  if (!info.hrtfs || info.hrtfs.length < 2) return;
  ui.hrtf.replaceChildren(...info.hrtfs.map((h) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.v = h.id;
    b.setAttribute('role', 'radio');
    b.textContent = HRTF_TEXT[h.id] || h.label;
    b.title = HRTF_TIP[h.id] || h.note;
    b.addEventListener('click', async () => {
      markSeg(ui.hrtf, h.id);
      b.classList.add('busy');
      try {
        const r = await engine.setHrtf(h.id);
        localStorage.setItem(HRTF_KEY, h.id);
        if (r) markSeg(ui.hrtf, r.hrtf);
      } catch (err) { console.error(err); } finally { b.classList.remove('busy'); }
    });
    return b;
  }));
  markSeg(ui.hrtf, info.hrtf);
  ui.ears.hidden = false;
}

// head tracking: the webcam is usually right above the screen, which makes it
// the natural front; the sound stays anchored to the picture
const tracker = new HeadTracker(
  (yaw) => engine.setYaw(yaw),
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

// ---------------------------------------------------------------- taking a film up again
// Where each film was left (by name and size, the last 200), as desktop
// players do: opened again, it goes on from there (Home: from the start).
const RESUME = 'spatial.v.resume';
const resumeKey = (f) => `${f.name}|${f.size}`;
let resumeFor = null;         // the film playing now (set once it plays: a film being opened is not it)
function resumeList() {
  try { return JSON.parse(localStorage.getItem(RESUME) || '{}') || {}; } catch { return {}; }
}
function resumeOf(f) {
  const e = resumeList()[resumeKey(f)];
  return e && e.t > 0 ? e.t : 0;
}
let resumeSaved = 0;
function saveResume(force = false) {
  const d = video.duration;
  if (!resumeFor || state.opening || !(d > 0) || !isFinite(d)) return;
  const now = performance.now();
  if (!force && now - resumeSaved < 5000) return;
  resumeSaved = now;
  const m = resumeList();
  const k = resumeFor;
  const t = seekTarget ?? video.currentTime;
  // the first moments, the credits, a film watched through: nothing worth keeping
  if (t < 20 || t > d - 30 || video.ended) delete m[k];
  else m[k] = { t: Math.floor(t), at: Date.now() };
  const keys = Object.keys(m);
  if (keys.length > 200) keys.sort((a, b) => m[a].at - m[b].at).slice(0, keys.length - 200).forEach((x) => delete m[x]);
  try { localStorage.setItem(RESUME, JSON.stringify(m)); } catch { /* storage full: not worth an error */ }
}
window.addEventListener('pagehide', () => saveResume(true));
video.addEventListener('pause', () => saveResume(true));

// ---------------------------------------------------------------- speed, frames, chapters, pictures
const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
function setRate(r, show = true) {
  video.playbackRate = r;
  video.defaultPlaybackRate = r;        // kept by the next film (a new source resets playbackRate to this)
  ui.rate.value = String(r);
  updatePosition();
  if (show) osd(`속도 ${r}×`);
}
ui.rate.addEventListener('change', () => { setRate(Number(ui.rate.value)); ui.rate.blur(); });
const rateStep = (d) => {
  const i = RATES.findIndex((r) => r >= video.playbackRate - 1e-6);
  setRate(RATES[Math.max(0, Math.min(RATES.length - 1, (i < 0 ? RATES.length - 1 : i) + d))]);
};

// one frame: the film's frame rate (FFmpeg's probe), else the spacing of the frames shown so far
let frameDur = 1 / 24;
if ('requestVideoFrameCallback' in video) {
  let last = null;
  const onFrame = (_, m) => {
    if (last && m.presentedFrames === last.n + 1) {
      const d = m.mediaTime - last.t;
      if (d > 0.004 && d < 0.1) frameDur = d;
    }
    last = { n: m.presentedFrames, t: m.mediaTime };
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
}
function frameLength() {
  const f = state.probe && state.probe.video && state.probe.video.fps;
  const [n, d] = String(f || '').split('/').map(Number);
  return n > 0 && d > 0 && n / d > 5 && n / d < 300 ? d / n : frameDur;
}
async function stepFrame(dir) {
  if (!state.file || !video.duration) return;
  if (!video.paused) await pause();
  const t = Math.max(0, Math.min(video.duration, video.currentTime + dir * frameLength()));
  video.currentTime = t;
  updatePosition(t);
  osd(`${dir > 0 ? '다음' : '이전'} 프레임 · ${fmt(t)}`);
}

function renderChapters() {
  const d = video.duration;
  const show = d > 0 && isFinite(d) ? state.chapters.filter((c) => c.t > 0.5 && c.t < d) : [];
  ui.chap.replaceChildren(...show.map((c) => {
    const i = document.createElement('i');
    i.style.left = `${(c.t / d) * 100}%`;
    return i;
  }));
}
function chapterAt(t) {
  let c = null;
  for (const x of state.chapters) if (x.t <= t + 0.01) c = x;
  return c;
}
function jumpChapter(dir) {
  if (!state.chapters.length || !video.duration) return;
  const t = seekTarget ?? video.currentTime;
  let to = null;
  if (dir > 0) to = state.chapters.find((c) => c.t > t + 0.5);
  else to = [...state.chapters].reverse().find((c) => c.t < t - 2) || { t: 0, title: '' };   // 2 s in: the chapter before
  if (!to) return;
  seekTo(to.t);
  const n = state.chapters.indexOf(to);
  osd(`챕터 ${n >= 0 ? n + 1 : 1}${to.title ? ` · ${to.title}` : ''}`);
}

// the time (and chapter) under the pointer on the seek bar
ui.seek.addEventListener('mousemove', (e) => {
  const d = video.duration;
  if (!(d > 0) || !isFinite(d)) return;
  const r = ui.seek.getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  const c = chapterAt(f * d);
  ui.tip.replaceChildren(fmt(f * d), ...(c && c.title ? [Object.assign(document.createElement('b'), { textContent: c.title })] : []));
  ui.tip.style.left = `${f * 100}%`;
  ui.tip.hidden = false;
});
ui.seek.addEventListener('mouseleave', () => { ui.tip.hidden = true; });

async function screenshot() {
  if (!video.videoWidth) return;
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  c.getContext('2d').drawImage(video, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  if (!blob) return;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${ui.title.textContent} ${fmt(video.currentTime).replace(/:/g, '-')}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  osd(`스크린샷 저장 (${c.width}×${c.height})`);
}

// subtitle size, on top of the size that follows the picture
const cueStyle = document.head.appendChild(document.createElement('style'));
function setSubSize(k, show = false) {
  k = Number.isFinite(k) ? Math.round(Math.max(0.6, Math.min(2, k)) * 20) / 20 : 1;
  cueStyle.textContent = k === 1 ? '' : `.screen video::cue { font-size: calc(clamp(16px, 2.6vw, 34px) * ${k}); }`;
  markSeg(ui.subsize, String(k));
  ui.spSize.value = `${Math.round(k * 100)}%`;
  localStorage.setItem('spatial.v.subsize', String(k));
  if (show) osd(`자막 크기 ${Math.round(k * 100)}%`);
}
ui.subsize.addEventListener('click', (e) => { if (e.target.dataset.v) setSubSize(Number(e.target.dataset.v)); });

/** Subtitles higher (or lower) on the picture: a share of its height, remembered. */
let subPos = 0;
function setSubPos(p, show = false) {
  subPos = Number.isFinite(p) ? Math.round(Math.max(-6, Math.min(60, p))) : 0;
  ui.screen.style.setProperty('--sub-up', `${subPos}%`);
  const txt = subPos === 0 ? '기본' : `${subPos > 0 ? '▲' : '▼'} ${Math.abs(subPos)}%`;
  ui.spPos.value = txt;
  localStorage.setItem('spatial.v.subpos', String(subPos));
  if (show) osd(`자막 위치 ${txt}`);
}

// the subtitle panel on the bar: size, sync, position
function subPanel(open) {
  ui.subPanel.hidden = !open;
  ui.subBtn.setAttribute('aria-expanded', String(open));
  if (open) wake();
}
ui.subBtn.addEventListener('click', () => subPanel(ui.subPanel.hidden));
ui.subPanel.addEventListener('click', (e) => {
  const b = e.target instanceof Element && e.target.closest('button');
  if (!b) return;
  const d = Number(b.dataset.d) * (e.shiftKey ? 10 : 1);
  const act = b.dataset.act;
  if (act === 'size') setSubSize(Number(localStorage.getItem('spatial.v.subsize') || 1) + Number(b.dataset.d), true);
  else if (act === 'size0') setSubSize(1, true);
  else if (act === 'sync') setSubDelay(state.subDelay + d);
  else if (act === 'sync0') setSubDelay(0);
  else if (act === 'pos') setSubPos(subPos + Number(b.dataset.d), true);
  else if (act === 'pos0') setSubPos(0, true);
});
document.addEventListener('pointerdown', (e) => {
  if (!ui.subPanel.hidden && !(e.target instanceof Element && e.target.closest('.subctl'))) subPanel(false);
});

// ---------------------------------------------------------------- media session
const setPlaying = (st) => { if (mode() === 'video' && navigator.mediaSession) navigator.mediaSession.playbackState = st; };
function updatePosition(at) {
  const m = navigator.mediaSession;
  if (mode() !== 'video' || !m || !m.setPositionState) return;
  const d = video.duration;
  try {
    if (!(d > 0 && isFinite(d))) { m.setPositionState(); return; }
    m.setPositionState({ duration: d, playbackRate: video.playbackRate || 1, position: Math.max(0, Math.min(at ?? video.currentTime, d)) });
  } catch { /* corrected by the next event */ }
}
function claimMediaSession() {
  const m = navigator.mediaSession;
  if (!m) return;
  const h = {
    play, pause: () => pause(),
    previoustrack: state.idx > 0 ? () => step(-1) : null,
    nexttrack: state.idx >= 0 && state.idx < state.list.length - 1 ? () => step(1) : null,
    seekto: (d) => { if (d.seekTime != null) seekTo(d.seekTime); },
    seekforward: (d) => seekBy(d.seekOffset || 10),
    seekbackward: (d) => seekBy(-(d.seekOffset || 10)),
  };
  for (const [a, fn] of Object.entries(h)) { try { m.setActionHandler(a, fn); } catch { /* unsupported */ } }
  m.metadata = state.file ? new MediaMetadata({ title: ui.title.textContent, album: 'Spatial' }) : null;
  updatePosition();
}

// ---------------------------------------------------------------- files, keys, mode
ui.open.addEventListener('click', () => ui.file.click());
ui.open2.addEventListener('click', () => ui.file.click());
ui.openDir.addEventListener('click', () => ui.folder.click());
ui.openDir2.addEventListener('click', () => ui.folder.click());
ui.file.addEventListener('change', () => { openFiles([...ui.file.files]); ui.file.value = ''; });
ui.folder.addEventListener('change', () => { openFiles([...ui.folder.files]); ui.folder.value = ''; });

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (mode() !== 'video') return;
  e.preventDefault(); dragDepth++; ui.drop.classList.add('show'); ui.screen.classList.add('dragging');
});
window.addEventListener('dragleave', () => {
  if (mode() !== 'video') return;
  if (--dragDepth <= 0) { dragDepth = 0; ui.drop.classList.remove('show'); ui.screen.classList.remove('dragging'); }
});
window.addEventListener('drop', (e) => {
  if (mode() !== 'video') return;
  e.preventDefault();
  dragDepth = 0;
  ui.drop.classList.remove('show');
  ui.screen.classList.remove('dragging');
  // readDrop takes the entries before it awaits: the DataTransfer empties when this handler returns
  readDrop(e.dataTransfer).then(openFiles).catch((err) => { console.error(err); message(`열지 못했습니다: ${err.message || err}`); });
});

// a list picked with the mouse lets go of the focus: the keys work the player again, not the list
document.addEventListener('change', (e) => { if (e.target instanceof HTMLSelectElement) e.target.blur(); });

window.addEventListener('keydown', (e) => {
  if (mode() !== 'video' || typing(e.target)) return;
  const k = e.code;
  if (k === 'Escape' && !ui.subPanel.hidden) subPanel(false);
  else if (k === 'Space') { e.preventDefault(); if (state.file) toggle(); }
  else if (k === 'KeyF') toggleFull();
  else if (k === 'KeyM') { video.muted = !video.muted; }
  else if (k === 'KeyB') setSpatial(!engine.spatial);
  else if (k === 'KeyD') setDialog({ off: 'on', on: 'strong', strong: 'off' }[engine.dialog]);
  else if (k === 'KeyN') setNight(!engine.night);
  else if (k === 'KeyS' && e.shiftKey) screenshot();
  else if (k === 'KeyS' && state.subs.length) {
    const cur = ui.sub.value === '' ? -1 : Number(ui.sub.value);
    chooseSub(cur + 1 < state.subs.length ? cur + 1 : -1);
    rememberSub();
  } else if (k === 'KeyH') toggleTracking();
  else if (k === 'BracketLeft' || k === 'BracketRight') {
    e.preventDefault();
    setSubDelay(state.subDelay + (k === 'BracketRight' ? 1 : -1) * (e.shiftKey ? 1 : 0.1));
  } else if (k === 'Backslash') setSubDelay(0);
  else if (k === 'PageDown' && state.list.length > 1) { e.preventDefault(); step(1); }
  else if (k === 'PageUp' && state.list.length > 1) { e.preventDefault(); step(-1); }
  else if (k === 'KeyC' && tracker.running) tracker.recenter();
  else if ((k === 'Period' || k === 'Comma') && e.shiftKey) rateStep(k === 'Period' ? 1 : -1);
  else if (k === 'Period' || k === 'Comma') stepFrame(k === 'Period' ? 1 : -1);
  else if (k === 'Backspace') { e.preventDefault(); setRate(1); }
  else if (/^(Digit|Numpad)\d$/.test(k) && !e.ctrlKey && !e.altKey && video.duration) {
    seekTo((video.duration * Number(k.slice(-1))) / 10);     // 0 = the start, 5 = the middle (as on video sites)
  } else if (k === 'Home' && state.file) { e.preventDefault(); seekTo(0); }
  // the arrows work wherever the focus is (a button, a slider, a list): the player's, not the control's
  else if (k === 'ArrowRight' || k === 'ArrowLeft') {
    e.preventDefault();
    if (e.ctrlKey) jumpChapter(k === 'ArrowRight' ? 1 : -1);
    else seekBy(k === 'ArrowRight' ? 5 : -5);
  } else if (k === 'ArrowUp' || k === 'ArrowDown') {
    e.preventDefault();
    const up = k === 'ArrowUp' ? 1 : -1;
    if (e.shiftKey) setSubPos(subPos + 2 * up, true);
    else if (e.ctrlKey) setSubSize(Number(localStorage.getItem('spatial.v.subsize') || 1) + 0.1 * up, true);
    else setVolume(Number(ui.vol.value) + 5 * up, true);
  }
});

window.addEventListener('spatial:mode', async (e) => {
  const on = e.detail === 'video';
  ui.dropText.textContent = on ? '영상이나 폴더를 놓으세요' : '여기에 놓으면 재생합니다';
  if (on) {
    state.can = state.can || browserCaps();
    serverCaps();
    claimMediaSession();
    showInfo();
    if (!engineInfo) ensureEngine().catch((err) => { console.error(err); ui.meta.textContent = '영화 공간 프로필을 불러오지 못했습니다'; });
    return;
  }
  if (tracker.running) tracker.stop();
  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
  if (!video.paused) await pause();
  setTimeout(() => { if (video.paused) engine.suspend(); }, 200);
});

// ---------------------------------------------------------------- restore settings
engine.hrtfId = localStorage.getItem(HRTF_KEY);
setSpatial(localStorage.getItem(KEY.mode) !== 'original');
const room = Number(localStorage.getItem(KEY.room) ?? 100);
setRoom(room >= 0 && room <= 150 ? room : 100);
setDialog(localStorage.getItem(KEY.dialog) || 'off');
setNight(localStorage.getItem(KEY.night) === 'on');
const vol = Number(localStorage.getItem(KEY.vol) ?? 100);
ui.vol.value = String(vol >= 0 && vol <= 100 ? vol : 100);
video.volume = Number(ui.vol.value) / 100;
setFill(ui.vol);
setFill(ui.seek);
setSubSize(Number(localStorage.getItem('spatial.v.subsize') || 1));
setSubPos(Number(localStorage.getItem('spatial.v.subpos') || 0));
