// Films, folders and subtitle files, for the video player. No DOM work
// except reading what was dropped, so it can be tested in Node.
//
//  - a dropped folder (with sub-folders) or a multi-file pick becomes a
//    playlist of its films in natural order ("2" before "10");
//  - subtitle files are paired with their film: same name (optionally with
//    a language / tag suffix, "Film.ko.srt", "Film.[Group].ass"), else the
//    same episode number ("S01E05", "- 05", "[05]", "第5話"), else - one
//    film in that folder - every subtitle there;
//  - SRT, WebVTT, SAMI (.smi, one track per language class), ASS / SSA are
//    turned into WebVTT; text in UTF-8, UTF-16 or the Korean / Japanese /
//    Chinese legacy encodings (CP949, Shift_JIS, GBK, Big5) is decoded.

export const VIDEO_EXT = /\.(mp4|m4v|mov|qt|mkv|mk3d|webm|avi|divx|xvid|wmv|asf|flv|f4v|ts|m2ts|mts|tp|trp|m2t|mpg|mpeg|m2v|mpe|vob|evo|vro|ogv|ogm|3gp|3g2|rm|rmvb|mxf|dv|nut|y4m|ivf|h264|264|h265|265|hevc|av1|obu)$/i;
export const SUB_EXT = /\.(srt|vtt|smi|sami|ass|ssa)$/i;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const pathOf = (f) => f.path || f.webkitRelativePath || f.name;
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const stem = (n) => n.replace(/\.[^.]+$/, '');
export const isVideo = (f) => VIDEO_EXT.test(f.name) || (/^video\//.test(f.type || '') && !SUB_EXT.test(f.name));
export const isSub = (f) => SUB_EXT.test(f.name);

// ---------------------------------------------------------------- reading a drop
/** Every file in a drop, folders included (each File gets .path, "folder/sub/name.ext"). */
export async function readDrop(dataTransfer) {
  // entries must be taken now: the DataTransfer is emptied once the event returns
  const entries = [...(dataTransfer.items || [])]
    .map((it) => (it.kind === 'file' && it.webkitGetAsEntry ? it.webkitGetAsEntry() : null));
  if (!entries.some(Boolean)) return [...dataTransfer.files];
  const out = [];
  const walk = async (entry, prefix) => {
    if (!entry) return;
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej)).catch(() => null);
      if (f) { Object.defineProperty(f, 'path', { value: prefix + f.name }); out.push(f); }
      return;
    }
    if (!entry.isDirectory) return;
    const reader = entry.createReader();
    for (;;) {                                        // readEntries returns at most 100 at a time
      const batch = await new Promise((res) => reader.readEntries(res, () => res([])));
      if (!batch.length) break;
      for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
    }
  };
  for (const e of entries) await walk(e, '');
  return out;
}

// ---------------------------------------------------------------- pairing films and subtitles
/** Episode number in a file name, or null. */
export function episodeOf(name) {
  const n = stem(name).replace(/\b(19|20)\d{2}\b/g, ' ')          // years
    .replace(/\b\d{3,4}p\b|\bx26[45]\b|\bh\.?26[45]\b|\b(?:10|8)bit\b|\b[257]\.1\b|\bac3\b|\bdts\b|\baac2?\.?0?\b/gi, ' ');
  const pats = [
    /s\d{1,2}\s*e(\d{1,4})/i, /\bep?\.?\s*(\d{1,4})\b/i, /第\s*(\d{1,4})\s*[話话集회]/, /(\d{1,4})\s*[話话集회화]/,
    /[\s_\-.[(#](\d{1,4})(?:v\d)?[\s_\-.\])]/, /[\s_\-.[(#](\d{1,4})(?:v\d)?$/, /^(\d{1,4})(?:v\d)?(?:[\s_\-.]|$)/,
  ];
  for (const p of pats) {
    const m = n.match(p);
    if (m) return Number(m[1]);
  }
  return null;
}

const norm = (s) => s.toLowerCase().replace(/[\s._\-[\]()]+/g, ' ').trim();

/** Films in natural order, each with its subtitle files. */
export function buildPlaylist(files) {
  const films = files.filter(isVideo).sort((a, b) => collator.compare(pathOf(a), pathOf(b)));
  const subs = files.filter(isSub);
  const list = films.map((file) => ({ file, name: stem(file.name), subs: [] }));
  const used = new Set();
  // 1. same name (the subtitle name starts with the film name)
  for (const item of list) {
    const key = norm(stem(item.file.name));
    for (const s of subs) {
      if (used.has(s)) continue;
      const sk = norm(stem(s.name));
      if (sk === key || sk.startsWith(`${key} `)) { item.subs.push(s); used.add(s); }
    }
  }
  // 2. same episode number, same folder first
  const eps = new Map(list.map((it) => [it, episodeOf(it.file.name)]));
  const uniqueEp = new Set([...eps.values()].filter((e) => e != null)).size === [...eps.values()].filter((e) => e != null).length;
  if (uniqueEp) {
    for (const s of subs) {
      if (used.has(s)) continue;
      const e = episodeOf(s.name);
      if (e == null) continue;
      const cands = list.filter((it) => eps.get(it) === e);
      const pick = cands.find((it) => dirOf(pathOf(it.file)) === dirOf(pathOf(s))) || cands[0];
      if (pick) { pick.subs.push(s); used.add(s); }
    }
  }
  // 3. the only film in a folder takes that folder's (and its sub-folders') remaining subtitles
  for (const s of subs) {
    if (used.has(s)) continue;
    const d = dirOf(pathOf(s));
    const inside = list.filter((it) => {
      const fd = dirOf(pathOf(it.file));
      return d === fd || d.startsWith(`${fd}/`) || (fd && fd.startsWith(`${d}/`));
    });
    if (inside.length === 1) { inside[0].subs.push(s); used.add(s); }
  }
  for (const it of list) it.subs.sort((a, b) => collator.compare(a.name, b.name));
  return { list, loose: subs.filter((s) => !used.has(s)) };
}

// ---------------------------------------------------------------- text decoding
/** Text of a subtitle file in whatever encoding it was saved. */
export function decodeText(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  // UTF-16 without BOM (before UTF-8: ASCII in UTF-16 is valid UTF-8 too): a
  // subtitle file is mostly ASCII (times, digits), so one byte of most pairs is 0
  const pairs = Math.min(b.length, 4000) >> 1;
  let zOdd = 0, zEven = 0;
  for (let i = 0; i < pairs; i++) { if (b[2 * i + 1] === 0) zOdd++; if (b[2 * i] === 0) zEven++; }
  if (pairs >= 2 && zOdd > 0.3 * pairs && zEven < 0.05 * pairs) return new TextDecoder('utf-16le').decode(b);
  if (pairs >= 2 && zEven > 0.3 * pairs && zOdd < 0.05 * pairs) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { /* a legacy code page */ }
  // the legacy code page that decodes with the fewest replacement characters
  let best = '', bad = Infinity;
  for (const enc of ['euc-kr', 'shift_jis', 'gbk', 'big5', 'windows-1252']) {
    let t;
    try { t = new TextDecoder(enc).decode(b); } catch { continue; }
    const n = (t.match(/�/g) || []).length;
    if (n < bad) { best = t; bad = n; }
    if (!n) break;
  }
  return best;
}

// ---------------------------------------------------------------- subtitle formats -> WebVTT
const pad = (n, w = 2) => String(n).padStart(w, '0');
export function vttTime(ms) {
  ms = Math.max(0, Math.round(ms));
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
}
const escape = (t) => t.replace(/&(?![a-z]+;|#\d+;)/gi, '&amp;').replace(/<(?!\/?[biu]>)/gi, '&lt;');
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unentity = (t) => t.replace(/&(#\d+|[a-z]+);?/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(Number(e.slice(1))) : ENTITIES[e.toLowerCase()] ?? m));
const cuesToVtt = (cues) => `WEBVTT\n\n${cues.filter((c) => c.end > c.start && c.text.trim())
  .map((c) => `${vttTime(c.start)} --> ${vttTime(c.end)}\n${c.text.trim()}`).join('\n\n')}\n`;

/** "01:02:03,450" (SRT), "1:02:03.45" (ASS: centiseconds), "02:03.450" (short WebVTT) -> ms */
export function clock(s) {
  const m = String(s).trim().match(/^(?:(\d+):)?(\d+):(\d+)(?:[,.](\d+))?/);
  if (!m) return NaN;
  return ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000
    + Number((m[4] || '0').padEnd(3, '0').slice(0, 3));
}

export function srtToVtt(text) {
  const blocks = text.replace(/\r\n?/g, '\n').replace(/^﻿/, '').split(/\n\s*\n/);
  const cues = [];
  const t = clock;
  for (const blk of blocks) {
    const lines = blk.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const text = lines.slice(i + 1).join('\n')
      .replace(/<\/?font[^>]*>/gi, '').replace(/\{\\[^}]*\}/g, '');
    const c = { start: t(a), end: t(b), text: escape(text) };
    if (!Number.isNaN(c.start) && !Number.isNaN(c.end)) cues.push(c);
  }
  return cuesToVtt(cues);
}

/** SAMI: one track per language class (KRCC, ENCC...). */
export function smiToVtt(text) {
  const src = text.replace(/\r\n?/g, '\n');
  const syncs = [...src.matchAll(/<sync\s+start\s*=\s*["']?(\d+)[^>]*>([\s\S]*?)(?=<sync|<\/body|$)/gi)];
  const byClass = new Map();
  for (let i = 0; i < syncs.length; i++) {
    const start = Number(syncs[i][1]);
    const body = syncs[i][2];
    const ps = [...body.matchAll(/<p(?:\s+class\s*=\s*["']?([\w-]+)["']?)?[^>]*>([\s\S]*?)(?=<p[\s>]|$)/gi)];
    const parts = ps.length ? ps.map((m) => [m[1] || '', m[2]]) : [['', body]];
    for (const [cls, raw] of parts) {
      const t = unentity(raw.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ')
        .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
      const list = byClass.get(cls) || [];
      const last = list[list.length - 1];
      if (last && last.end == null) last.end = start;
      if (t) list.push({ start, end: null, text: escape(t) });
      byClass.set(cls, list);
    }
  }
  const css = (src.match(/<style[\s\S]*?<\/style>/i) || [''])[0];
  const langOfClass = (cls) => {
    const m = css.match(new RegExp(`\\.${cls}\\s*\\{[^}]*lang\\s*:\\s*([\\w-]+)`, 'i'));
    if (m) return m[1].slice(0, 2).toLowerCase();
    const k = cls.toUpperCase();
    return k.startsWith('KR') || k.startsWith('KO') ? 'ko' : k.startsWith('EN') || k.startsWith('US') ? 'en'
      : k.startsWith('JP') || k.startsWith('JA') ? 'ja' : k.startsWith('CN') || k.startsWith('ZH') ? 'zh' : '';
  };
  const tracks = [];
  for (const [cls, list] of byClass) {
    if (!list.length) continue;
    for (const c of list) if (c.end == null) c.end = c.start + 4000;
    tracks.push({ cls, lang: langOfClass(cls), vtt: cuesToVtt(list) });
  }
  return tracks;
}

export function assToVtt(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let format = null, inEvents = false;
  const cues = [];
  for (const line of lines) {
    if (/^\[events\]/i.test(line)) { inEvents = true; continue; }
    if (/^\[/.test(line)) { inEvents = false; continue; }
    if (!inEvents) continue;
    if (/^format:/i.test(line)) { format = line.slice(7).split(',').map((x) => x.trim().toLowerCase()); continue; }
    if (!/^dialogue:/i.test(line) || !format) continue;
    const vals = line.slice(9).split(',');
    const textIdx = format.indexOf('text');
    const row = Object.fromEntries(format.map((k, i) => [k, i === textIdx ? vals.slice(i).join(',') : (vals[i] || '').trim()]));
    if (/\\p[1-9]/.test(row.text)) continue;                    // vector drawings
    const body = row.text.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ');
    cues.push({ start: clock(row.start), end: clock(row.end), text: escape(body) });
  }
  cues.sort((a, b) => a.start - b.start);
  return cuesToVtt(cues.filter((c) => !Number.isNaN(c.start) && !Number.isNaN(c.end)));
}

// ---------------------------------------------------------------- names
const LANGS = {
  ko: '한국어', kor: '한국어', korean: '한국어', kr: '한국어', en: 'English', eng: 'English', english: 'English',
  ja: '日本語', jpn: '日本語', jp: '日本語', japanese: '日本語', zh: '中文', chi: '中文', zho: '中文', chs: '中文 (简体)',
  cht: '中文 (繁體)', sc: '中文 (简体)', tc: '中文 (繁體)', fr: 'Français', fre: 'Français', fra: 'Français',
  de: 'Deutsch', ger: 'Deutsch', deu: 'Deutsch', es: 'Español', spa: 'Español', it: 'Italiano', ita: 'Italiano',
  pt: 'Português', por: 'Português', ru: 'Русский', rus: 'Русский',
};
export const langName = (l) => LANGS[(l || '').toLowerCase()] || l || '';

/** Language code a subtitle file name carries ("Film.ko.srt", "Film [KOR].ass"), or ''. */
export function langOfFile(name, film = '') {
  const base = norm(stem(name));
  const f = norm(film);
  const own = f && base.startsWith(f);
  // past the film's own name any word counts; otherwise only the last two
  // ("Show - 02.eng"), so a title word such as "Korean" is not taken for a tag
  const words = (own ? base.slice(f.length) : base).split(' ').reverse().slice(0, own ? undefined : 2);
  for (const w of words) {
    if (LANGS[w]) return { korean: 'ko', kor: 'ko', kr: 'ko', english: 'en', eng: 'en', japanese: 'ja', jpn: 'ja', jp: 'ja' }[w] || w;
  }
  if (/[가-힣]/.test(name)) return 'ko';
  return '';
}

/** WebVTT tracks of one subtitle file: [{ label, lang, vtt }]. */
export function subtitleTracks(name, buf, film = '') {
  const text = decodeText(buf);
  const lang = langOfFile(name, film);
  const own = stem(name);
  const tag = film && own.toLowerCase().startsWith(film.toLowerCase()) && own.length > film.length + 1
    ? own.slice(film.length).replace(/^[\s._\-]+/, '') : '';
  const label = (l) => [langName(l), !l && tag ? tag : ''].filter(Boolean).join(' ') || stem(name);
  if (/\.(smi|sami)$/i.test(name)) {
    return smiToVtt(text).map((t) => ({ label: label(t.lang || lang), lang: t.lang || lang, vtt: t.vtt }));
  }
  const vtt = /\.vtt$/i.test(name) ? text.replace(/^﻿/, '') : /\.(ass|ssa)$/i.test(name) ? assToVtt(text) : srtToVtt(text);
  return [{ label: label(lang), lang, vtt }];
}
