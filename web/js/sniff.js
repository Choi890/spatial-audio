// What a film holds, read from its container header in a few milliseconds,
// before the browser is given it. Chrome opens Matroska / MP4 whose sound it
// cannot decode (AC-3, E-AC-3, DTS, TrueHD...) and plays the picture silently;
// finding that out by playing costs a second or more. Reading the codec IDs
// first sends such a film to FFmpeg at once. Only a sure answer counts: when
// the header cannot be read, the player tries the browser as before.
//
//   Matroska / WebM  EBML: Segment > Tracks > TrackEntry (TrackType, CodecID)
//   MP4 / MOV        moov > trak > mdia (hdlr) > minf > stbl > stsd (entry type)

// sound and picture the browser decodes when it plays a file (<video src>)
const MKV_AUDIO = /^A_(AAC|MPEG\/L3|OPUS|VORBIS|FLAC|PCM\/)/;
const MKV_VIDEO = /^V_(MPEG4\/ISO\/AVC|MPEGH\/ISO\/HEVC|VP8|VP9|AV1)$/;
const MP4_AUDIO = new Set(['mp4a', 'Opus', 'fLaC', '.mp3']);
const MP4_VIDEO = new Set(['avc1', 'avc3', 'hvc1', 'hev1', 'vp09', 'av01']);
const NAMES = {
  A_AC3: 'AC-3', A_EAC3: 'E-AC-3', A_TRUEHD: 'TrueHD', A_MLP: 'MLP', A_DTS: 'DTS', 'A_MPEG/L2': 'MP2',
  'ac-3': 'AC-3', 'ec-3': 'E-AC-3', mlpa: 'TrueHD', dtsc: 'DTS', dtsh: 'DTS-HD', dtsl: 'DTS-HD MA', dtse: 'DTS Express',
  alac: 'ALAC', sowt: 'PCM', twos: 'PCM', lpcm: 'PCM', ipcm: 'PCM', mp4v: 'MPEG-4', apch: 'ProRes', apcn: 'ProRes',
  apcs: 'ProRes', apco: 'ProRes', ap4h: 'ProRes',
  V_MPEG2: 'MPEG-2', 'V_MPEGH/ISO/HEVC': 'HEVC', hvc1: 'HEVC', hev1: 'HEVC', 'V_MS/VFW/FOURCC': 'VfW', V_THEORA: 'Theora',
};
const nameOf = (id) => NAMES[id] || NAMES[id.split('/')[0]] || id.replace(/^[AV]_/, '');

/**
 * @param {File} file
 * @param {{hevc?: boolean}} can what this browser decodes
 * @returns {Promise<{audio: string[], video: string[], chapters: {t: number, title: string}[],
 *   badAudio: string|null, badVideo: string|null} | null>}
 *   the codec IDs of the tracks, the chapters (Matroska), and the first track the browser cannot
 *   play; null when unsure
 */
export async function sniff(file, can = {}) {
  try {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return verdict(await matroska(file), can, 'mkv');
    const type = String.fromCharCode(...head.slice(4, 8));
    if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(type)) return verdict(await mp4(file), can, 'mp4');
  } catch { /* unreadable: let the browser try */ }
  return null;
}

function verdict(tracks, can, kind) {
  if (!tracks || (!tracks.audio.length && !tracks.video.length)) return null;
  const okA = (c) => (kind === 'mkv' ? MKV_AUDIO.test(c) : MP4_AUDIO.has(c));
  const okV = (c) => (kind === 'mkv' ? MKV_VIDEO.test(c) : MP4_VIDEO.has(c))
    && (can.hevc !== false || !/HEVC|hvc1|hev1/.test(c));
  // the browser plays the first (default) track of each kind
  const a = tracks.audio[0], v = tracks.video[0];
  return {
    chapters: [],
    ...tracks,
    badAudio: a && !okA(a) ? nameOf(a) : null,
    badVideo: v && !okV(v) ? nameOf(v) : null,
  };
}

// ---------------------------------------------------------------- Matroska
// IDs keep their length marker; sizes drop it (all ones = unknown size)
function vint(b, o, keepMarker) {
  const first = b[o];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (!(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || o + len > b.length) return null;
  let v = keepMarker ? first : first & (0xff >> len);
  let ones = v === (0xff >> len);
  for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; ones = ones && b[o + i] === 0xff; }
  return { v, len, unknown: !keepMarker && ones };
}

const SEGMENT = 0x18538067, TRACKS = 0x1654ae6b, ENTRY = 0xae, TYPE = 0x83, CODEC = 0x86, CLUSTER = 0x1f43b675;
const CHAPTERS = 0x1043a770, EDITION = 0x45b9, ATOM = 0xb6, CH_START = 0x91, CH_HIDDEN = 0x98, CH_DISPLAY = 0x80;
const CH_STRING = 0x85;

/** The children of an element: [id, body start, body end]. */
function* elements(b, from, to) {
  for (let p = from; p < to;) {
    const id = vint(b, p, true);
    const sz = id && vint(b, p + id.len, false);
    if (!sz) return;
    const body = p + id.len + sz.len;
    const end = sz.unknown ? to : Math.min(to, body + sz.v);
    yield [id.v, body, end];
    p = end;
  }
}
const uint = (b, from, to) => { let v = 0; for (let i = from; i < to; i++) v = v * 256 + b[i]; return v; };
const utf8 = new TextDecoder();

async function matroska(file) {
  // Tracks and Chapters sit near the start (after SeekHead and Info): 2 MB is plenty
  const b = new Uint8Array(await file.slice(0, Math.min(file.size, 2 << 20)).arrayBuffer());
  const out = { audio: [], video: [], chapters: [] };
  let found = false;
  let o = 0;
  while (o < b.length) {
    const id = vint(b, o, true);
    const size = id && vint(b, o + id.len, false);
    if (!size) break;
    const body = o + id.len + size.len;
    if (id.v === SEGMENT) { o = body; continue; }               // go inside
    if (id.v === CLUSTER) break;                                // the frames: the header ends here
    const end = size.unknown ? b.length : Math.min(b.length, body + size.v);
    if (id.v === TRACKS) {
      for (const [eid, eb, ee] of elements(b, body, end)) if (eid === ENTRY) entry(b, eb, ee, out);
      found = true;
    }
    if (id.v === CHAPTERS && !out.chapters.length) chapters(b, body, end, out.chapters);
    if (size.unknown) break;
    o = body + size.v;
  }
  return found ? out : null;
}

function entry(b, from, to, out) {
  let type = 0, codec = '';
  for (const [id, body, end] of elements(b, from, to)) {
    if (id === TYPE) type = b[body];
    if (id === CODEC) codec = String.fromCharCode(...b.subarray(body, end)).replace(/\0+$/, '');
  }
  if (type === 1 && codec) out.video.push(codec);
  if (type === 2 && codec) out.audio.push(codec);
}

/** The first edition's top-level chapters: [{t (s), title}], in time order. */
function chapters(b, from, to, list) {
  for (const [id, body, end] of elements(b, from, to)) {
    if (id !== EDITION) continue;
    for (const [aid, ab, ae] of elements(b, body, end)) {
      if (aid !== ATOM) continue;
      let t = null, title = '', hidden = false;
      for (const [x, xb, xe] of elements(b, ab, ae)) {
        if (x === CH_START) t = uint(b, xb, xe) / 1e9;
        if (x === CH_HIDDEN) hidden = uint(b, xb, xe) === 1;
        if (x === CH_DISPLAY && !title) {
          for (const [y, yb, ye] of elements(b, xb, xe)) if (y === CH_STRING) { title = utf8.decode(b.subarray(yb, ye)); break; }
        }
      }
      if (t != null && !hidden) list.push({ t, title });
    }
    break;
  }
  list.sort((x, y) => x.t - y.t);
}

// ---------------------------------------------------------------- MP4 / MOV
async function read(file, at, n) {
  return new DataView(await file.slice(at, Math.min(file.size, at + n)).arrayBuffer());
}

async function mp4(file) {
  // walk the top level by headers only (mdat can be gigabytes); read moov whole
  for (let at = 0, guard = 0; at + 8 <= file.size && guard < 64; guard++) {
    const h = await read(file, at, 16);
    if (h.byteLength < 8) return null;
    let len = h.getUint32(0);
    const type = String.fromCharCode(h.getUint8(4), h.getUint8(5), h.getUint8(6), h.getUint8(7));
    if (len === 1) len = Number(h.getBigUint64(8));
    else if (len === 0) len = file.size - at;
    if (len < 8) return null;
    if (type === 'moov') {
      if (len > 64 << 20) return null;
      return moov(new Uint8Array(await file.slice(at, at + len).arrayBuffer()));
    }
    at += len;
  }
  return null;
}

function* kids(b, from, to) {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let o = from; o + 8 <= to;) {
    let len = d.getUint32(o);
    let hdr = 8;
    if (len === 1) { len = Number(d.getBigUint64(o + 8)); hdr = 16; } else if (len === 0) len = to - o;
    if (len < hdr) return;
    yield { type: String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]), body: o + hdr, end: Math.min(to, o + len) };
    o += len;
  }
}
const child = (b, box, type) => { for (const k of kids(b, box.body, box.end)) if (k.type === type) return k; return null; };

function moov(b) {
  const out = { audio: [], video: [] };
  for (const trak of kids(b, 8, b.length)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(b, trak, 'mdia');
    const hdlr = mdia && child(b, mdia, 'hdlr');
    const stbl = mdia && child(b, child(b, mdia, 'minf') || { body: 0, end: 0 }, 'stbl');
    const stsd = stbl && child(b, stbl, 'stsd');
    if (!hdlr || !stsd) continue;
    const kind = String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12));
    // stsd: version/flags (4), entry count (4), then the first entry: size (4), type (4)
    const e = stsd.body + 8;
    const fourcc = String.fromCharCode(...b.subarray(e + 4, e + 8));
    if (kind === 'vide') out.video.push(fourcc);
    if (kind === 'soun') out.audio.push(fourcc);
  }
  return out;
}
