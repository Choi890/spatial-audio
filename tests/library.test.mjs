// Films, folders and subtitles (web/js/library.js): pairing and conversion.
//   node tests/library.test.mjs
import assert from 'node:assert/strict';
import {
  assToVtt, buildPlaylist, clock, decodeText, episodeOf, langOfFile, smiToVtt, srtToVtt, subtitleTracks,
} from '../web/js/library.js';

let n = 0;
const check = (name, fn) => { fn(); n++; console.log(`  ok  ${name}`); };
const file = (path, type = '') => ({ name: path.split('/').pop(), path, type });
const names = (list) => list.map((it) => [it.file.name, it.subs.map((s) => s.name)]);

check('clock: SRT, ASS centiseconds, short WebVTT', () => {
  assert.equal(clock('01:02:03,450'), 3723450);
  assert.equal(clock('1:02:03.45'), 3723450);
  assert.equal(clock('0:00:01.5'), 1500);
  assert.equal(clock('02:03.450'), 123450);
  assert.ok(Number.isNaN(clock('nonsense')));
});

check('SRT -> WebVTT (font tags gone, < escaped, CRLF, no index lines)', () => {
  const v = srtToVtt('﻿1\r\n00:00:01,000 --> 00:00:02,500\r\n<font color="#fff">Hello</font> <i>there</i>\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\na < b\r\n');
  assert.equal(v, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHello <i>there</i>\n\n00:00:03.000 --> 00:00:04.000\na &lt; b\n');
});

check('SAMI -> one WebVTT track per language, &nbsp; ends a line', () => {
  const smi = `<SAMI><HEAD><STYLE><!--
  .KRCC { Name:Korean; lang:ko-KR; }
  .ENCC { Name:English; lang:en-US; }
  --></STYLE></HEAD><BODY>
  <SYNC Start=1000><P Class=KRCC>안녕<br>하세요
  <SYNC Start=1000><P Class=ENCC>Hello
  <SYNC Start=2500><P Class=KRCC>&nbsp;
  <SYNC Start=2500><P Class=ENCC>&nbsp;
  <SYNC Start=3000><P Class=KRCC>다음 &amp; 끝
  </BODY></SAMI>`;
  const t = smiToVtt(smi);
  assert.deepEqual(t.map((x) => [x.cls, x.lang]), [['KRCC', 'ko'], ['ENCC', 'en']]);
  assert.equal(t[0].vtt, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\n안녕\n하세요\n\n00:00:03.000 --> 00:00:07.000\n다음 &amp; 끝\n');
  assert.equal(t[1].vtt, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500\nHello\n');
});

check('ASS -> WebVTT (override tags, \\N, commas in text, drawings skipped)', () => {
  const ass = `[Script Info]\nTitle: x\n\n[V4+ Styles]\nFormat: Name, Fontname\nStyle: Default,Arial\n\n[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.50,0:00:03.00,Default,,0,0,0,,{\\an8\\i1}Hello, world\\Nsecond
Dialogue: 0,0:00:04.00,0:00:05.25,Default,,0,0,0,,{\\p1}m 0 0 l 10 10{\\p0}
Comment: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,not shown
Dialogue: 0,0:00:00.20,0:00:00.90,Default,,0,0,0,,first`;
  assert.equal(assToVtt(ass), 'WEBVTT\n\n00:00:00.200 --> 00:00:00.900\nfirst\n\n00:00:01.500 --> 00:00:03.000\nHello, world\nsecond\n');
});

check('text decoding: UTF-8, CP949 (Korean), UTF-16 with and without BOM', () => {
  assert.equal(decodeText(new TextEncoder().encode('안녕 hi').buffer), '안녕 hi');
  assert.equal(decodeText(new Uint8Array([0xbe, 0xc8, 0xb3, 0xe7, 0x20, 0x68, 0x69]).buffer), '안녕 hi');
  const u16 = (bom) => { const s = '자막 test'; const b = new Uint8Array((bom ? 2 : 0) + s.length * 2); if (bom) { b[0] = 0xff; b[1] = 0xfe; } for (let i = 0; i < s.length; i++) { b[(bom ? 2 : 0) + 2 * i] = s.charCodeAt(i) & 255; b[(bom ? 2 : 0) + 2 * i + 1] = s.charCodeAt(i) >> 8; } return b.buffer; };
  assert.equal(decodeText(u16(true)), '자막 test');
  assert.equal(decodeText(u16(false).slice(0)).replace(/\u0000/g, ''), '자막 test');
});

check('episode numbers', () => {
  const cases = {
    'Show.S01E05.1080p.WEB.x264.mkv': 5, '[Group] Anime - 12 [1080p].mkv': 12, '[Group] Anime - 07v2 [BD].mkv': 7,
    'Anime 第3話.mp4': 3, '드라마 4회.mp4': 4, 'Film.2019.1080p.BluRay.mkv': null, 'EP.09.mkv': 9, '03.mkv': 3,
    'Show.S02E10.ko.srt': 10, '[Other] Anime - 12.ass': 12, 'Show - 02.eng.ass': 2, 'Show.07.ko.smi': 7,
    'Movie.5.1.mkv': null,
  };
  for (const [k, v] of Object.entries(cases)) assert.equal(episodeOf(k), v, k);
});

check('one film + its subtitles in a folder (names differ)', () => {
  const { list, loose } = buildPlaylist([
    file('Movie (2019)/Movie.2019.1080p.BluRay.x264.mkv'), file('Movie (2019)/Subs/English.srt'),
    file('Movie (2019)/Subs/Korean.smi'), file('Movie (2019)/poster.jpg', 'image/jpeg'),
  ]);
  assert.deepEqual(names(list), [['Movie.2019.1080p.BluRay.x264.mkv', ['English.srt', 'Korean.smi']]]);
  assert.equal(loose.length, 0);
});

check('a season: natural order, subtitles by name and by episode', () => {
  const { list } = buildPlaylist([
    file('S/Show - 10.mkv'), file('S/Show - 2.mkv'), file('S/Show - 1.mkv'),
    file('S/Show - 1.ko.srt'), file('S/Show - 1.en.srt'),
    file('S/subs/[Fansub] Show 02 (BD).ass'), file('S/subs/[Fansub] Show 10 (BD).ass'),
  ]);
  assert.deepEqual(names(list), [
    ['Show - 1.mkv', ['Show - 1.en.srt', 'Show - 1.ko.srt']],
    ['Show - 2.mkv', ['[Fansub] Show 02 (BD).ass']],
    ['Show - 10.mkv', ['[Fansub] Show 10 (BD).ass']],
  ]);
});

check('loose subtitles stay loose when they match nothing', () => {
  const { list, loose } = buildPlaylist([file('a/One.mkv'), file('a/Two.mkv'), file('a/notes.srt')]);
  assert.deepEqual(names(list), [['One.mkv', []], ['Two.mkv', []]]);
  assert.deepEqual(loose.map((s) => s.name), ['notes.srt']);
});

check('subtitle languages and labels from names', () => {
  assert.equal(langOfFile('Film.ko.srt', 'Film'), 'ko');
  assert.equal(langOfFile('Film [KOR].ass', 'Film'), 'ko');
  assert.equal(langOfFile('Film.English.srt', 'Film'), 'en');
  assert.equal(langOfFile('한글자막.smi'), 'ko');
  // paired by episode number: the name differs from the film's
  assert.equal(langOfFile('Show - 02.eng.ass', 'Show S01E02'), 'en');
  assert.equal(langOfFile('The Korean Story 02.srt', 'Other'), '');
  const [e] = subtitleTracks('Show - 02.eng.ass', new TextEncoder().encode('[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,Hi\n').buffer, 'Show S01E02');
  assert.equal(e.label, 'English');
  const [t] = subtitleTracks('Film.ko.srt', new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n자막\n').buffer, 'Film');
  assert.equal(t.label, '한국어');
  assert.match(t.vtt, /^WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n자막/);
});

console.log(`library OK: ${n} checks`);
