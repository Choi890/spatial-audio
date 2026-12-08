// Video preparation with FFmpeg, for the film player (optional).
//
// The browser plays most films directly (MP4 / WebM / MKV with H.264, HEVC,
// VP9, AV1 and AAC, Opus, FLAC, MP3). When it cannot - Dolby Digital (AC-3),
// Dolby Digital Plus (E-AC-3, also with Atmos), Dolby TrueHD, DTS / DTS-HD,
// PCM in MKV, MPEG-2 / VC-1 video, an embedded subtitle track, another audio
// language - the page uploads the file to this local server, which prepares
// a version the browser can play:
//
//   video    copied when the browser decodes it; otherwise re-encoded
//            (NVENC / Quick Sync when present, else x264 / x265). HDR stays
//            HDR (HEVC Main 10, PQ / HLG signalling kept) when the browser
//            decodes HEVC Main 10; otherwise it is tone-mapped to SDR.
//   audio    the chosen track; AAC / Opus / FLAC / MP3 copied, anything else
//            decoded and stored losslessly as FLAC with its channel layout
//            (5.1, 7.1; an Atmos track gives its 7.1 bed), 48 kHz
//   subtitle every text track (SRT, ASS, mov_text, WebVTT) as WebVTT
//
// Everything stays on this computer (127.0.0.1); files live in the system
// temp folder and are deleted when the next film is opened or the server
// restarts. FFmpeg is looked for on the PATH, on the PATH as it is now in the
// registry (an install after this server started, e.g. winget, is found
// without a restart) and in the usual install folders; FFMPEG_DIR overrides.
// Without FFmpeg the API says so and the page plays what the browser can.
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const DIR = join(tmpdir(), 'spatial-media');
const jobs = new Map();     // id -> { dir, src, probe, state, progress, message, proc, subs }
let caps = null;            // { ffmpeg, version, encoders, path }
let capsAt = 0;             // when a missing FFmpeg was last looked for
let capsJob = null;         // the look in progress: every caller waits for the same one
const BIN = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
const PLACEBO_DEV = ['-init_hw_device', 'vulkan=vk', '-filter_hw_device', 'vk'];
const PLACEBO_VF = 'hwupload,libplacebo=tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709'
  + ':range=tv:format=yuv420p,hwdownload,format=yuv420p';
const TRACE = (m) => { if (process.env.SPATIAL_TRACE) console.error(`[srv ${Date.now() % 100000}] ${m}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GPU_DECODE = new Set(['h264', 'hevc', 'av1', 'vp9', 'mpeg2video', 'vc1']);
const WIN = process.platform === 'win32';

const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
// sound copied as it is (the rest becomes FLAC): what browsers play inside MP4 also when fed piece
// by piece (Chrome's Media Source takes no MP3 in MP4, so MP3 is decoded to FLAC, losing nothing)
const KEEP_AUDIO = new Set(['aac', 'opus', 'flac']);
// bitmap subtitles (Blu-ray PGS, DVD VobSub, DVB): no text to convert, so they
// can only be drawn into the picture (re-encode) when chosen
const IMAGE_SUBS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub', 'pgssub', 'dvdsub']);

function run(cmd, args, { onLine, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    const p = spawn(cmd, args, { windowsHide: true });
    if (onSpawn) onSpawn(p);
    p.stdout.on('data', (d) => {
      out += d;
      if (onLine) {
        const lines = out.split('\n');
        out = lines.pop();
        lines.forEach(onLine);
      }
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-8000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').slice(-3).join(' ') || `exit ${code}`))));
  });
}

/** What this machine can do: FFmpeg present, which hardware encoders work. */
// PATH as stored now (user + system), with %VARS% expanded: the server's own
// environment is a snapshot from when it was started.
async function registryPath() {
  if (!WIN) return [];
  const keys = ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'];
  const dirs = [];
  for (const k of keys) {
    const out = await run('reg', ['query', k, '/v', 'Path']).catch(() => '');
    const m = out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.*)/i);
    if (m) dirs.push(...m[1].trim().split(';'));
  }
  return dirs.map((d) => d.replace(/%([^%]+)%/g, (_, n) => process.env[n] || '')).filter(Boolean);
}

async function subdirs(dir) {
  return (await fs.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
}

/** Folder holding ffmpeg and ffprobe, or null. */
async function findFfmpeg() {
  const exe = (n) => (WIN ? `${n}.exe` : n);
  const dirs = [process.env.FFMPEG_DIR, ...(process.env.PATH || '').split(delimiter), ...(await registryPath())];
  if (WIN) {
    const local = process.env.LOCALAPPDATA || '', home = process.env.USERPROFILE || '';
    dirs.push(join(local, 'Microsoft', 'WinGet', 'Links'));
    // winget: ...\WinGet\Packages\Gyan.FFmpeg_...\ffmpeg-<version>-full_build\bin
    for (const pkg of await subdirs(join(local, 'Microsoft', 'WinGet', 'Packages'))) {
      if (/ffmpeg/i.test(pkg)) for (const d of await subdirs(pkg)) dirs.push(join(d, 'bin'));
    }
    dirs.push('C:\\ffmpeg\\bin', join(process.env.ProgramFiles || 'C:\\Program Files', 'ffmpeg', 'bin'),
      join(process.env.ProgramData || 'C:\\ProgramData', 'chocolatey', 'bin'), join(home, 'scoop', 'shims'),
      join(home, 'ffmpeg', 'bin'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/snap/bin');
  }
  for (const d of dirs) {
    if (d && existsSync(join(d, exe('ffmpeg'))) && existsSync(join(d, exe('ffprobe')))) return d;
  }
  return null;
}

export function capabilities() {
  // found once is enough; a missing FFmpeg is looked for again (it may be installed meanwhile)
  if (caps && (caps.ffmpeg || Date.now() - capsAt < 5000)) return Promise.resolve(caps);
  // published only when complete: a caller arriving while the encoders are
  // being tried must not see an empty list (it would refuse to re-encode)
  capsJob = capsJob || lookForFfmpeg().finally(() => { capsJob = null; });
  return capsJob;
}

async function lookForFfmpeg() {
  capsAt = Date.now();
  const found = { ffmpeg: false, version: '', encoders: [], path: '' };
  const dir = await findFfmpeg();
  if (!dir) { caps = found; return caps; }
  BIN.ffmpeg = join(dir, WIN ? 'ffmpeg.exe' : 'ffmpeg');
  BIN.ffprobe = join(dir, WIN ? 'ffprobe.exe' : 'ffprobe');
  try {
    const v = await run(BIN.ffmpeg, ['-hide_banner', '-version']);
    found.version = v.split('\n')[0].replace(/^ffmpeg version\s+/, '').split(' ')[0];
    found.ffmpeg = true;
    found.path = dir;
  } catch { caps = found; return caps; }
  const tryEnc = async (e) => {
    try {
      await run(BIN.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1', '-c:v', e, '-f', 'null', '-']);
      return true;
    } catch { return false; }
  };
  for (const e of ['hevc_nvenc', 'h264_nvenc', 'hevc_qsv', 'h264_qsv', 'hevc_amf', 'h264_amf', 'libx265', 'libx264']) {
    if (await tryEnc(e)) found.encoders.push(e);
  }
  // HDR -> SDR on the GPU (libplacebo, Vulkan): many times faster than zscale on the CPU
  try {
    await run(BIN.ffmpeg, ['-v', 'error', ...PLACEBO_DEV, '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1,format=yuv420p10le',
      '-vf', PLACEBO_VF, '-f', 'null', '-']);
    found.placebo = true;
  } catch { found.placebo = false; }
  caps = found;
  return caps;
}

// A GPU left idle starts its first encoder slowly (the driver brings it out of its power
// saving state: half a second or more, seen as a later first picture). A film on its way
// may need the hardware encoder: a tiny encode now, while the film arrives and is probed,
// has it ready. Cheap when not needed (a tenth of a second of black, on the GPU).
let warmAt = 0;
function warmUp() {
  if (!caps || !caps.ffmpeg || Date.now() - warmAt < 10000) return;
  const enc = caps.encoders.find((e) => /_(nvenc|qsv|amf)$/.test(e) && e.startsWith('h264'));
  if (!enc) return;
  warmAt = Date.now();
  run(BIN.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1', '-c:v', enc, '-f', 'null', '-'])
    .then(() => TRACE('warm'), () => {});
}

export async function cleanAll() {
  await fs.rm(DIR, { recursive: true, force: true }).catch(() => {});
}

function summarize(p) {
  const streams = p.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const hdr = v && (v.color_transfer === 'smpte2084' ? 'HDR10' : v.color_transfer === 'arib-std-b67' ? 'HLG' : null);
  const dv = !!(v && (v.side_data_list || []).some((d) => /dovi/i.test(d.side_data_type || '')));
  const bits = v ? (/10|12/.test(v.pix_fmt || '') ? (/12/.test(v.pix_fmt) ? 12 : 10) : 8) : 0;
  // browsers decode 4:2:0 only (4:2:2 / 4:4:4 H.264, HEVC RExt, AV1 High need a re-encode)
  const c420 = v ? /420|nv12|nv21|p010|p016/.test(v.pix_fmt || 'yuv420p') : true;
  const lang = (s) => (s.tags && (s.tags.language || s.tags.LANGUAGE)) || '';
  const title = (s) => (s.tags && (s.tags.title || s.tags.TITLE)) || '';
  return {
    duration: Number(p.format && p.format.duration) || 0,
    start: Number(p.format && p.format.start_time) || 0,
    format: p.format && p.format.format_name,
    video: v ? {
      index: v.index, codec: v.codec_name, profile: v.profile, width: v.width, height: v.height, pix_fmt: v.pix_fmt,
      bits, c420,
      fps: v.avg_frame_rate, hdr, dolbyVision: dv, primaries: v.color_primaries, transfer: v.color_transfer,
      space: v.color_space,
    } : null,
    audio: streams.filter((s) => s.codec_type === 'audio').map((s, k) => ({
      k, index: s.index, codec: s.codec_name, profile: s.profile || '', channels: s.channels,
      layout: s.channel_layout || '', rate: Number(s.sample_rate), lang: lang(s), title: title(s),
      default: !!(s.disposition && s.disposition.default),
    })),
    chapters: (p.chapters || []).map((c) => ({ t: Number(c.start_time) || 0, title: title(c) })),
    subs: streams.filter((s) => s.codec_type === 'subtitle').map((s, k) => ({
      k, index: s.index, codec: s.codec_name, lang: lang(s), title: title(s), text: TEXT_SUBS.has(s.codec_name),
      image: IMAGE_SUBS.has(s.codec_name),
      default: !!(s.disposition && s.disposition.default), forced: !!(s.disposition && s.disposition.forced),
    })),
  };
}

async function probe(file) {
  const out = await run(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file]);
  return summarize(JSON.parse(out));
}

// video: copy or re-encode, for what the browser says it decodes
// reencode: the browser opened the stream but failed to decode part of it
// (a damaged section, or a stream its decoder rejects mid-way): decode with
// FFmpeg, which conceals errors, and encode afresh.
function videoArgs(v, can, reencode = false, conceal = false) {
  const by = (yes8, yes10) => (v.bits === 8 ? yes8 : v.bits === 10 && yes10);
  const ok420 = v.c420 !== false;
  const decodable = !reencode && (
    (v.codec === 'h264' && by(true, can.h264_10) && (ok420 || can.h264_444))
    || (v.codec === 'hevc' && ok420 && by(can.hevc, can.hevc10))
    || (v.codec === 'av1' && ok420 && by(can.av1, can.av110))
    || (v.codec === 'vp9' && ok420 && by(can.vp9, can.vp910)));
  if (decodable) {
    return { args: ['-c:v', 'copy', ...(v.codec === 'hevc' ? ['-tag:v', 'hvc1'] : [])], how: 'copy', hdr: v.hdr, vf: null, pre: [] };
  }
  const enc = caps.encoders;
  const hevcEnc = ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx265'].find((e) => enc.includes(e));
  const h264Enc = ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'].find((e) => enc.includes(e));
  const quality = {
    hevc_nvenc: ['-preset', 'p4', '-rc', 'vbr', '-cq', '22', '-b:v', '0'],
    h264_nvenc: ['-preset', 'p4', '-rc', 'vbr', '-cq', '20', '-b:v', '0'],
    hevc_qsv: ['-global_quality', '22'], h264_qsv: ['-global_quality', '21'],
    hevc_amf: ['-rc', 'cqp', '-qp_i', '22', '-qp_p', '24'], h264_amf: ['-rc', 'cqp', '-qp_i', '20', '-qp_p', '22'],
    libx265: ['-preset', 'faster', '-crf', '22'], libx264: ['-preset', 'veryfast', '-crf', '20'],
  };
  // a keyframe every 2 s: the fragments a player can join at
  const [fn, fd] = String(v.fps || '24/1').split('/').map(Number);
  const gop = ['-g', String(Math.max(12, Math.round(2 * (fn / (fd || 1) || 24))))];
  // decode on the GPU too, for the codecs GPUs decode (not ProRes, MPEG-4 Part 2, WMV...), and not
  // when FFmpeg is here to conceal damage (software decoding hides more)
  const hw = enc.some((e) => e.endsWith('_nvenc')) ? 'cuda' : WIN ? 'd3d11va' : 'auto';
  const pre = conceal || !GPU_DECODE.has(v.codec) ? [] : ['-hwaccel', hw];
  if (v.hdr && can.hevc10 && hevcEnc) {          // keep HDR: HEVC Main 10 with the source signalling
    const pix = hevcEnc === 'hevc_qsv' ? 'p010le' : hevcEnc === 'libx265' ? 'yuv420p10le' : 'p010le';
    return {
      how: `${hevcEnc} (HDR 유지)`, hdr: v.hdr, vf: null, pre,
      args: ['-c:v', hevcEnc, ...quality[hevcEnc], ...gop, '-pix_fmt', pix, '-profile:v', 'main10', '-tag:v', 'hvc1',
        '-color_primaries', v.primaries || 'bt2020', '-color_trc', v.transfer, '-colorspace', v.space || 'bt2020nc'],
    };
  }
  if (!h264Enc) throw new Error('이 영상을 다시 인코딩할 인코더가 없습니다');
  const args = ['-c:v', h264Enc, ...quality[h264Enc], ...gop, '-pix_fmt', 'yuv420p'];
  if (v.hdr) {                                     // tone-map to SDR (BT.709)
    return {
      how: `${h264Enc} (SDR로 톤 매핑${caps.placebo ? ', GPU' : ''})`, hdr: null,
      pre: caps.placebo ? [...pre, ...PLACEBO_DEV] : pre,
      vf: caps.placebo ? PLACEBO_VF
        : 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,'
        + 'zscale=t=bt709:m=bt709:r=tv,format=yuv420p',
      args: [...args, '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'],
    };
  }
  return { how: h264Enc, hdr: null, args, vf: 'format=yuv420p', pre };
}

function audioArgs(a) {
  if (!a) return { args: [], how: '없음' };
  if (KEEP_AUDIO.has(a.codec) && a.channels <= 8) return { args: ['-c:a', 'copy'], how: 'copy' };
  return {
    how: 'FLAC (무손실)',
    // compression level 0: the file stays on this computer, speed matters more than size
    args: ['-c:a', 'flac', '-compression_level', '0', '-ar', '48000', ...(a.channels > 8 ? ['-ac', '8'] : []),
      '-sample_fmt', 's32'],
  };
}

// A run: one FFmpeg pass writing fragmented MP4 (ftyp, moov without samples,
// then moof + mdat pairs). The player joins while it is written (/live), so
// a film starts in seconds however long the whole conversion takes. A run
// can start part-way (opts.at): with -copyts the fragments keep the film's
// own clock, so picture and sound stay aligned wherever a run begins.
async function prepare(job, opts) {
  await capabilities();                       // the encoders, and where FFmpeg is
  const { probe: pr, dir } = job;
  const src = input(job, true);
  const can = opts.can || {};
  const a = pr.audio.find((x) => x.k === (opts.audio ?? -1)) || pr.audio.find((x) => x.default) || pr.audio[0];
  const v = pr.video;
  // a bitmap subtitle drawn into the picture (needs a re-encode)
  const burn = v && opts.burn != null ? pr.subs.find((x) => x.k === opts.burn && x.image) : null;
  const va = v ? videoArgs(v, can, !!opts.reencode || !!burn, !!opts.reencode)
    : { args: [], how: '없음', vf: null, pre: [] };
  const vi = v ? v.index ?? await videoIndex(job.src) : 0;
  let vmap = [];
  if (burn) {
    vmap = ['-filter_complex', `[0:${burn.index}]scale=${v.width}:${v.height}[s];`
      + `[0:${vi}][s]overlay=eof_action=pass${va.vf ? `,${va.vf}` : ''}[v]`, '-map', '[v]'];
  } else if (v) {
    vmap = ['-map', `0:${vi}`, ...(va.vf ? ['-vf', va.vf] : [])];
  }
  const aa = audioArgs(a);
  const dur = pr.duration || 1;
  const at = Math.max(0, Math.min(Number(opts.at) || 0, dur - 1));
  const from = at > 3 ? at : 0;
  const n = job.runs = (job.runs || 0) + 1;
  const out = join(dir, `play-${n}.mp4`);
  const pass = {
    n, start: from, offset: from ? -(pr.start || 0) : 0, out, pos: 0, initEnd: 0, index: [], tracks: new Map(),
    done: false, failed: false, scanning: false, mime: mimeOf(v, va, a, aa),
  };
  const old = job.lastRun;
  job.run = pass;
  job.lastRun = pass;
  job.out = null;
  if (old) setTimeout(() => fs.rm(old.out, { force: true }).catch(() => {}), 5000);
  const args = ['-hide_banner', '-y', '-nostats', '-progress', 'pipe:1', ...va.pre,
    ...(from ? ['-copyts', '-ss', String(from)] : []), ...inputArgs(job, src),
    ...(from ? ['-avoid_negative_ts', 'disabled'] : []),
    ...vmap,
    ...(a ? ['-map', `0:${a.index}`] : []),
    ...va.args, ...aa.args, '-sn', '-dn', '-map_chapters', '-1',
    '-movflags', `+frag_keyframe+empty_moov+default_base_moof${from ? '+frag_discont' : ''}`,
    '-min_frag_duration', '1000000', ...(v ? [] : ['-frag_duration', '2000000']), out];
  // text subtitles: their own pass, next to this one (a stream played while written cannot carry them)
  if (!job.subsJob) job.subsJob = extractSubs(job);
  job.state = 'running';
  job.progress = from / dur;
  job.plan = { video: va.how, audio: aa.how, hdr: va.hdr || null, audioTrack: a ? a.k : -1, burn: burn ? burn.k : null };
  let proc = null;
  const tick = setInterval(() => {
    scan(pass).then(() => {
      if (job.run === pass && pass.index.length) job.progress = Math.min(0.99, pass.index[pass.index.length - 1].t / dur);
    });
  }, 250);
  try {
    // a run that fails before its first fragment (its read of /src dropped: Windows now and then
    // drops a new loopback connection under load) starts again, a couple of times, while it is current
    for (let tries = 0; ; tries++) {
      try {
        await run(BIN.ffmpeg, args, { onSpawn: (pc) => { TRACE('ffmpeg spawn'); proc = pc; job.proc = pc; } });
        break;
      } catch (err) {
        TRACE(`ffmpeg failed (run ${n}): ${String(err.message || err).slice(-200)}`);
        if (pass.index.length || job.run !== pass || job.state === 'cancelled' || tries >= 2) throw err;
        Object.assign(pass, { pos: 0, initEnd: 0 });
        pass.tracks.clear();
      }
    }
    await scan(pass, true);
    pass.done = true;
    if (job.run === pass) {
      job.out = out;
      job.state = 'done';
      job.progress = 1;
    }
  } catch (err) {
    pass.failed = true;
    if (job.run === pass && job.state !== 'cancelled') { job.state = 'error'; job.message = String(err.message || err); }
  } finally {
    clearInterval(tick);
    if (job.proc === proc) job.proc = null;
  }
}

async function extractSubs(job) {
  const text = job.probe.subs.filter((x) => x.text);
  const subs = [];
  if (text.length) {
    const args = ['-hide_banner', '-y', '-nostats', ...inputArgs(job)];
    for (const x of text) {
      const f = join(job.dir, `sub-${x.k}.vtt`);
      args.push('-map', `0:${x.index}`, '-c:s', 'webvtt', '-f', 'webvtt', f);
      subs.push({ ...x, file: f });
    }
    try { await run(BIN.ffmpeg, args); } catch (err) { console.warn('subtitles:', err.message); subs.length = 0; }
  }
  job.subs = subs;
  job.subsReady = true;
}

/** The MSE type of a run's output, or null when it cannot be named. */
function mimeOf(v, va, a, aa) {
  const codecs = [];
  if (v) {
    const ten = v.bits === 10;
    codecs.push(va.how !== 'copy' ? (/^hevc|x265/.test(va.how) ? 'hvc1.2.4.L153.B0' : 'avc1.640033') : {
      h264: v.c420 === false ? 'avc1.F40033' : ten ? 'avc1.6E0033' : 'avc1.640033',
      hevc: ten ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L153.B0',
      av1: `av01.0.13M.${ten ? '10' : '08'}`,
      vp9: ten ? 'vp09.02.51.10' : 'vp09.00.51.08',
    }[v.codec]);
  }
  if (a) codecs.push(aa.how !== 'copy' ? 'flac' : { aac: 'mp4a.40.2', opus: 'opus', flac: 'flac', mp3: 'mp4a.6B' }[a.codec]);
  if (!codecs.length || codecs.some((c) => !c)) return null;
  return `${v ? 'video' : 'audio'}/mp4; codecs="${codecs.join(',')}"`;
}

// ---------------------------------------------------------------- the fragments written so far
function* boxes(b, from, to) {
  let o = from;
  while (o + 8 <= to) {
    let len = b.readUInt32BE(o);
    let hdr = 8;
    if (len === 1) { len = Number(b.readBigUInt64BE(o + 8)); hdr = 16; } else if (len === 0) len = to - o;
    if (len < hdr) return;
    yield { type: b.toString('latin1', o + 4, o + 8), body: o + hdr, end: Math.min(o + len, to) };
    o += len;
  }
}

/** Reads the boxes FFmpeg added since the last look: track time scales (moov) and where each fragment starts (moof). */
async function scan(run, final = false) {
  if (run.scanning && !final) return;
  while (run.scanning) await sleep(20);
  run.scanning = true;
  let fh = null;
  try {
    fh = await fs.open(run.out, 'r');
    const { size } = await fh.stat();
    const head = Buffer.alloc(16);
    while (run.pos + 8 <= size) {
      await fh.read(head, 0, 16, run.pos);
      let len = head.readUInt32BE(0);
      const type = head.toString('latin1', 4, 8);
      let hdr = 8;
      if (len === 1) { len = Number(head.readBigUInt64BE(8)); hdr = 16; }
      if (len < hdr) break;                                   // not written yet
      if (type === 'moov' || type === 'moof') {
        if (run.pos + len > size) break;
        const box = Buffer.alloc(len);
        await fh.read(box, 0, len, run.pos);
        if (type === 'moov') { TRACE('moov'); readTracks(run, box, hdr); run.initEnd = run.pos + len; }
        else {
          const t = fragmentTime(run, box, hdr);
          if (t != null) { if (!run.index.length) TRACE(`frag1 t=${t}`); run.index.push({ t, off: run.pos }); }
        }
      }
      run.pos += len;
    }
  } catch { /* not there yet */ } finally {
    if (fh) await fh.close().catch(() => {});
    run.scanning = false;
  }
}
function readTracks(run, b, hdr) {
  for (const trak of boxes(b, hdr, b.length)) {
    if (trak.type !== 'trak') continue;
    let id = 0, scale = 0, kind = '';
    for (const x of boxes(b, trak.body, trak.end)) {
      if (x.type === 'tkhd') id = b.readUInt32BE(x.body + (b[x.body] === 1 ? 20 : 12));
      if (x.type !== 'mdia') continue;
      for (const y of boxes(b, x.body, x.end)) {
        if (y.type === 'mdhd') scale = b.readUInt32BE(y.body + (b[y.body] === 1 ? 20 : 12));
        if (y.type === 'hdlr') kind = b.toString('latin1', y.body + 8, y.body + 12);
      }
    }
    run.tracks.set(id, { scale, kind });
  }
}
function fragmentTime(run, b, hdr) {
  let first = null;
  for (const traf of boxes(b, hdr, b.length)) {
    if (traf.type !== 'traf') continue;
    let id = 0, time = null;
    for (const x of boxes(b, traf.body, traf.end)) {
      if (x.type === 'tfhd') id = b.readUInt32BE(x.body + 4);
      if (x.type === 'tfdt') time = b[x.body] === 1 ? Number(b.readBigUInt64BE(x.body + 4)) : b.readUInt32BE(x.body + 4);
    }
    const tr = run.tracks.get(id);
    if (time == null || !tr || !tr.scale) continue;
    const t = time / tr.scale + run.offset;
    if (tr.kind === 'vide') return t;                         // the picture decides where a fragment starts
    first = first == null ? t : Math.min(first, t);
  }
  return first;
}

/**
 * The run as it is written: the init segment, then the fragments from the
 * one at or before t, then whatever FFmpeg adds, until the run ends.
 */
async function serveLive(req, res, job, q) {
  TRACE(`live req run ${q.get('run')} t ${q.get('t')}`);
  const run = job.run;
  if (!run || String(run.n) !== q.get('run')) { TRACE(`live 409: run ${run && run.n} asked ${q.get('run')}`); send(res, 409, { error: 'this run has been replaced' }); return; }
  let gone = false;
  res.on('close', () => { gone = true; });
  const alive = () => !gone && job.run === run && jobs.get(job.id) === job;
  while (alive() && !run.index.length && !run.done && !run.failed) await sleep(100);
  if (!alive() || !run.index.length) { TRACE('live: nothing'); if (!gone) send(res, 409, { error: 'nothing to play' }); return; }
  const t = Number(q.get('t')) || 0;
  let frag = run.index[0];
  for (const f of run.index) { if (f.t <= t + 0.05) frag = f; else break; }
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store', 'X-Fragment-Time': String(frag.t) });
  const fh = await fs.open(run.out, 'r');
  try {
    const init = Buffer.alloc(run.initEnd);
    await fh.read(init, 0, run.initEnd, 0);
    TRACE('live init out');
    if (!res.write(init)) await drained(res);
    let pos = frag.off;
    const buf = Buffer.alloc(1 << 20);
    while (alive()) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead > 0) {
        pos += bytesRead;
        if (!res.write(Buffer.from(buf.subarray(0, bytesRead)))) await drained(res);
        continue;
      }
      if (run.done || run.failed) break;
      await sleep(120);
    }
  } finally {
    TRACE(`live end run ${run.n}: ${gone ? 'page left' : run.done ? 'run done' : run.failed ? 'run failed' : 'replaced'}`);
    await fh.close().catch(() => {});
    res.end();
  }
}

/** A run as the page sees it. */
function runInfo(r) {
  return r ? {
    n: r.n, start: r.start, offset: r.offset, mime: r.mime, done: r.done, frags: r.index.length,
    upTo: r.index.length ? r.index[r.index.length - 1].t : null,
  } : null;
}

async function videoIndex(src) {
  const out = await run(BIN.ffprobe, ['-v', 'error', '-select_streams', 'v', '-show_entries',
    'stream=index:stream_disposition=attached_pic', '-of', 'json', src]);
  const s = (JSON.parse(out).streams || []).find((x) => !(x.disposition && x.disposition.attached_pic));
  return s ? s.index : 0;
}

// ---------------------------------------------------------------- HTTP
/**
 * Until a response takes more (or its connection is gone); leaves no listener behind.
 * A connection already closed resolves at once: its 'close' has fired and will not again,
 * and a wait on it would leave the caller suspended for good, its file handle with it
 * (collected unclosed, which ends the process).
 */
const drained = (res) => new Promise((r) => {
  if (res.destroyed || res.closed || res.writableEnded) { r(); return; }
  const go = () => { res.off('drain', go); res.off('close', go); r(); };
  res.on('drain', go);
  res.on('close', go);
});
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }).end(data);
};

async function readJson(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e5) throw new Error('too large'); }
  return s ? JSON.parse(s) : {};
}

async function serveRange(req, res, file, type) {
  const st = await fs.stat(file);
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let start = 0, end = st.size - 1, code = 200;
  if (m) {
    start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
    end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }).end();
      return;
    }
    code = 206;
  }
  res.writeHead(code, {
    'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
    ...(code === 206 ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(file, { start, end }).pipe(res);
}

// ---------------------------------------------------------------- a film arriving in slices
// The browser sends the film in fixed-size slices, several at once (faster
// than one stream): its end first (where Matroska keeps its index and many
// MP4s their moov), then from the start. /src serves FFmpeg whatever has
// arrived and waits for the rest; where it waits (job.want) goes back to the
// browser, which sends the slices from there next. So conversion starts on
// the first megabytes, and a run far into the film waits for the few slices
// it needs, not for the whole upload.
function newJob(id, dir, name, size, slice) {
  return {
    id, dir, src: join(dir, `src-${name}`.slice(0, 120)), size, slice, parts: new Map(), got: 0, complete: false,
    want: null, waiters: new Set(), fhOpen: null, state: 'uploading', progress: 0, probe: null, out: null, subs: [],
    run: null,
  };
}
function arrived(job, n) {
  job.got += n;
  if (job.got >= job.size && !job.complete) TRACE('upload complete');
  if (job.got >= job.size) job.complete = true;
  for (const w of job.waiters) w();
  job.waiters.clear();
}
const more = (job, ms = 1000) => new Promise((r) => {
  job.waiters.add(r);
  setTimeout(() => { job.waiters.delete(r); r(); }, ms);
});
/** The end of what has arrived from pos on (pos itself when nothing has). */
function arrivedTo(job, pos) {
  if (job.complete) return job.size;
  let end = pos;
  for (;;) {
    const at = Math.floor(end / job.slice) * job.slice;
    const part = job.parts.get(at);
    if (!part || end >= at + part.written) return end;
    end = at + part.written;
    if (part.written < part.len || end >= job.size) return end;
  }
}

async function receivePart(req, res, job, at) {
  const len = Number(req.headers['content-length']);
  if (!(at >= 0) || at % job.slice || !(len > 0) || at + len > job.size) { send(res, 400, { error: 'bad slice' }); return; }
  if (jobs.get(job.id) !== job) { send(res, 410, { error: 'this film was closed' }); return; }
  // one handle for every slice: slices arriving together must not each open one (an
  // overwritten handle is never closed, and Node ends the process over it)
  job.fhOpen = job.fhOpen || fs.open(job.src, 'r+');
  const fh = await job.fhOpen;
  if (jobs.get(job.id) !== job) { send(res, 410, { error: 'this film was closed' }); return; }
  const before = job.parts.get(at);         // a slice sent again: its bytes count once
  if (before) job.got -= before.written;
  const part = { len, written: 0 };
  job.parts.set(at, part);
  let pos = at;
  let chain = Promise.resolve();
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      const p0 = pos;
      pos += chunk.length;
      req.pause();
      chain = chain.then(() => fh.write(chunk, 0, chunk.length, p0)).then(() => {
        part.written += chunk.length;
        arrived(job, chunk.length);
        req.resume();
      }, reject);
    });
    req.on('end', () => chain.then(resolve, reject));
    req.on('error', reject);
    // a slice cut off (the page closed, another film opened): no 'end', and no 'error' either
    req.on('close', () => { if (!req.complete) reject(new Error('slice cut off')); });
  });
  if (process.env.SPATIAL_TRACE > 1) TRACE(`slice ${at / job.slice} in`);
  // where FFmpeg waits: the page sends from there next (steering at the pace of slices)
  if (process.env.SPATIAL_TRACE > 1) TRACE(`slice ${at} in, want ${job.want}`);
  send(res, 200, { ok: true, want: job.complete ? null : job.want ?? null });
}

/** The source: any range, served as far as it has arrived; a read past that waits (and says where). */
async function serveSource(req, res, job, wanting) {
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const start = m && m[1] ? Number(m[1]) : m && m[2] ? Math.max(0, job.size - Number(m[2])) : 0;
  const end = m && m[1] && m[2] ? Math.min(Number(m[2]), job.size - 1) : job.size - 1;
  if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${job.size}` }).end(); return; }
  res.writeHead(m ? 206 : 200, {
    'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ...(m ? { 'Content-Range': `bytes ${start}-${end}/${job.size}` } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  TRACE(`src ${start}-${end === job.size - 1 ? '' : end} ${wanting ? 'want' : ''}`);
  let gone = false;
  res.on('close', () => { gone = true; });
  const fh = await fs.open(job.src, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let pos = start;
    while (pos <= end && !gone && jobs.get(job.id) === job) {
      const to = arrivedTo(job, pos);
      if (to <= pos) {
        if (wanting) job.want = pos;
        if (process.env.SPATIAL_TRACE > 1) TRACE(`src waits at ${pos}`);
        await more(job);
        continue;
      }
      if (wanting && job.want === pos) job.want = null;
      const n = Math.min(buf.length, to - pos, end + 1 - pos);
      const { bytesRead } = await fh.read(buf, 0, n, pos);
      if (!bytesRead) { await more(job); continue; }
      pos += bytesRead;
      if (!res.write(Buffer.from(buf.subarray(0, bytesRead)))) await drained(res);
    }
  } finally {
    await fh.close().catch(() => {});
    res.end();
  }
}

/** Where FFmpeg reads the film: the file once all of it is here, else /src. */
function input(job, wanting = false) {
  return job.complete ? job.src : `${job.base}/api/media/${job.id}/src${wanting ? '?want=1' : ''}`;
}
function inputArgs(job, src = input(job)) {
  return ['-i', src];
}

/**
 * Probes a film still arriving. ffprobe reads it through /src, which hands
 * over bytes as they come and steers the upload to what it waits for, so it
 * starts at once instead of waiting for whole slices.
 */
async function probeArriving(job) {
  TRACE('probe go');
  if (!job.complete) {
    try {
      const pr = summarize(JSON.parse(await run(BIN.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format',
        '-show_streams', '-show_chapters', input(job, true)])));
      if (pr.duration > 0 && (pr.video || pr.audio.length)) { TRACE('probe done'); return pr; }
    } catch { /* needs more of the film: wait for all of it */ }
    while (!job.complete) await more(job);
  }
  return probe(job.src);
}

async function drop(id) {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  job.state = 'cancelled';
  if (job.proc) job.proc.kill();
  for (const w of job.waiters) w();
  if (job.fhOpen) {
    // a write still in flight ends with an error (caught) once the handle is closed
    const fh = await job.fhOpen.catch(() => null);
    if (fh) await fh.close().catch(() => {});
  }
  await fs.rm(job.dir, { recursive: true, force: true }).catch(() => {});
}

/** Handles /api/... requests; returns false for anything else. */
const PENDING = new Map();     // (trace) requests not answered yet
let pendingN = 0;
if (process.env.SPATIAL_TRACE) {
  let beat = Date.now();
  setInterval(() => {                       // a late beat: the event loop was blocked
    const late = Date.now() - beat - 1000;
    if (late > 300) TRACE(`event loop blocked ${late} ms`);
    beat = Date.now();
  }, 1000).unref();
  // a loop blocked for good never beats late: a thread of its own says so while it lasts
  const { Worker } = await import('node:worker_threads');
  const tick = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(tick, 0, Date.now() % 1e9);
  setInterval(() => { Atomics.store(tick, 0, Date.now() % 1e9); }, 200).unref();
  new Worker(`const { workerData: t } = require('node:worker_threads'); const fs = require('node:fs');
    setInterval(() => { const late = Date.now() % 1e9 - Atomics.load(t, 0);
      if (late > 3000) fs.writeSync(2, '[watchdog] event loop stuck ' + late + ' ms\\n'); }, 1000);`,
  { eval: true, workerData: tick }).unref();
  setInterval(() => {
    const now = Date.now();
    const old = [...PENDING.values()].filter((p) => now - p.t0 > 5000 && !/\/(src|live)$/.test(p.path));
    if (old.length) TRACE(`waiting: ${old.map((p) => `${p.method} ${p.path} ${((now - p.t0) / 1000).toFixed(0)}s`).join(', ')}`);
  }, 5000).unref();
}

export async function handle(req, res, path) {
  if (!path.startsWith('/api/')) return false;
  const pid = ++pendingN;
  if (process.env.SPATIAL_TRACE) {
    PENDING.set(pid, { method: req.method, path, t0: Date.now() });
    res.on('finish', () => PENDING.delete(pid));
    res.on('close', () => PENDING.delete(pid));
  }
  try {
    if (path === '/api/caps') { send(res, 200, await capabilities()); return true; }
    if (!(await capabilities()).ffmpeg) { send(res, 501, { error: 'FFmpeg가 설치되어 있지 않습니다' }); return true; }

    if (path === '/api/media' && req.method === 'POST') {
      // one film at a time: the previous one is removed
      for (const id of [...jobs.keys()]) await drop(id);
      const id = randomBytes(8).toString('hex');
      const dir = join(DIR, id);
      await fs.mkdir(dir, { recursive: true });
      const name = (new URL(req.url, 'http://x').searchParams.get('name') || 'video').replace(/[^\w.\-]+/g, '_');
      const src = join(dir, `src-${name}`.slice(0, 120));
      await new Promise((resolve, reject) => {
        const w = createWriteStream(src);
        req.pipe(w);
        w.on('finish', resolve);
        w.on('error', reject);
        req.on('error', reject);
      });
      const job = {
        id, dir, src, state: 'probed', progress: 0, probe: await probe(src), out: null, subs: [], run: null,
        complete: true, waiters: new Set(),
      };
      jobs.set(id, job);
      send(res, 200, { id, probe: job.probe });
      return true;
    }
    if (path === '/api/media/new' && req.method === 'POST') {
      // a film sent in slices: the job first, the bytes after (PUT /part?at=)
      for (const id of [...jobs.keys()]) await drop(id);
      const q = new URL(req.url, 'http://x').searchParams;
      const size = Number(q.get('size'));
      if (!(size > 0)) { send(res, 400, { error: 'size?' }); return true; }
      const id = randomBytes(8).toString('hex');
      const dir = join(DIR, id);
      await fs.mkdir(dir, { recursive: true });
      const slice = Math.max(1 << 20, Number(q.get('slice')) || 16 << 20);
      const job = newJob(id, dir, (q.get('name') || 'video').replace(/[^\w.\-]+/g, '_'), size, slice);
      TRACE('new');
      warmUp();
      job.base = `http://127.0.0.1:${req.socket.localPort}`;
      await (await fs.open(job.src, 'w')).close();
      jobs.set(id, job);
      send(res, 200, { id });
      return true;
    }
    const m = path.match(/^\/api\/media\/([0-9a-f]{16})(\/.*)?$/);
    const job = m && jobs.get(m[1]);
    if (!job) { send(res, 404, { error: 'unknown media' }); return true; }
    const sub = m[2] || '';
    if (sub === '/part' && req.method === 'PUT') {
      await receivePart(req, res, job, Number(new URL(req.url, 'http://x').searchParams.get('at')));
    } else if (sub === '/src') {
      await serveSource(req, res, job, new URL(req.url, 'http://x').searchParams.has('want'));
    } else if (sub === '/probe') {
      job.probe = job.probe || await (job.probing = job.probing || probeArriving(job));
      if (job.state === 'uploading') job.state = 'probed';
      send(res, 200, { id: job.id, probe: job.probe });
    } else if (sub === '/prepare' && req.method === 'POST') {
      TRACE('prepare');
      const opts = await readJson(req);
      // the run before stops (its output is its own file; its end no longer touches the job)
      if (job.proc) { job.state = 'cancelled'; job.proc.kill(); }
      // running from now: a poll right after this must not see the last run's 'done'
      // (and no run until the new one exists: its fragments are not the old run's)
      Object.assign(job, { state: 'running', progress: 0, message: '', run: null });
      // a failure before FFmpeg starts (no encoder, a bad option) is this film's error, not the server's
      prepare(job, opts).catch((err) => { job.state = 'error'; job.message = String(err.message || err); });
      // answered once the run exists (before FFmpeg's first fragment): the page sets up its
      // player meanwhile, and /live waits for the fragment
      for (let i = 0; i < 1000 && !job.run && job.state === 'running'; i++) await sleep(5);
      send(res, 202, { ok: true, state: job.state, message: job.message || '', plan: job.plan || null, run: runInfo(job.run) });
    } else if (sub === '/status') {
      const r = job.run;
      send(res, 200, {
        state: job.state, progress: job.progress, message: job.message || '', plan: job.plan || null,
        subsReady: !!job.subsReady, received: job.complete ? 1 : job.size ? job.got / job.size : 0, want: job.complete ? null : job.want ?? null,
        subs: job.subsReady ? job.subs.map(({ k, lang, title, codec, default: d, forced }) => ({ k, lang, title, codec, default: d, forced })) : [],
        run: runInfo(r),
      });
    } else if (sub === '/live') {
      await serveLive(req, res, job, new URL(req.url, 'http://x').searchParams);
    } else if (sub === '/play.mp4' && job.out) {
      await serveRange(req, res, job.out, 'video/mp4');
    } else if (/^\/sub\/\d+\.vtt$/.test(sub)) {
      const k = Number(sub.match(/\d+/)[0]);
      const s = job.subs.find((x) => x.k === k);
      if (!s) send(res, 404, { error: 'no such subtitle' });
      else await serveRange(req, res, s.file, 'text/vtt; charset=utf-8');
    } else if (sub === '' && req.method === 'DELETE') {
      await drop(job.id);
      send(res, 200, { ok: true });
    } else {
      send(res, 404, { error: 'not found' });
    }
  } catch (err) {
    if (!res.headersSent) send(res, 500, { error: String(err.message || err) });
  }
  return true;
}
