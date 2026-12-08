// Container sniffing (web/js/sniff.js) on real files made by FFmpeg.
// Run: node tests/sniff.test.mjs   (skipped when FFmpeg is not on the PATH)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sniff } from '../web/js/sniff.js';

try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch {
  console.log('SNIFF TEST: ffmpeg not on PATH - skipped');
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'spatial-sniff-'));
const V = ['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=24:d=1'];
const A = (ch) => ['-f', 'lavfi', '-i', `sine=f=440:d=1,aformat=channel_layouts=${ch}`];
const cases = [
  // name, extra args, expected [badAudio, badVideo]
  ['h264_ac3.mkv', [...V, ...A('5.1'), '-c:v', 'libx264', '-c:a', 'ac3'], ['AC-3', null]],
  ['h264_eac3.mkv', [...V, ...A('5.1'), '-c:v', 'libx264', '-c:a', 'eac3'], ['E-AC-3', null]],
  ['h264_dts.mkv', [...V, ...A('5.1'), '-c:v', 'libx264', '-c:a', 'dca', '-strict', '-2'], ['DTS', null]],
  ['h264_truehd.mkv', [...V, ...A('5.1'), '-c:v', 'libx264', '-c:a', 'truehd', '-strict', '-2'], ['TrueHD', null]],
  ['h264_aac.mkv', [...V, ...A('stereo'), '-c:v', 'libx264', '-c:a', 'aac'], [null, null]],
  ['h264_pcm.mkv', [...V, ...A('stereo'), '-c:v', 'libx264', '-c:a', 'pcm_s24le'], [null, null]],
  ['mpeg2_mp2.mkv', [...V, ...A('stereo'), '-c:v', 'mpeg2video', '-c:a', 'mp2'], ['MP2', 'MPEG-2']],
  ['vp9_opus.webm', [...V, ...A('stereo'), '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-c:a', 'libopus'], [null, null]],
  ['h264_aac.mp4', [...V, ...A('stereo'), '-c:v', 'libx264', '-c:a', 'aac'], [null, null]],
  ['h264_aac_faststart.mp4', [...V, ...A('stereo'), '-c:v', 'libx264', '-c:a', 'aac', '-movflags', '+faststart'], [null, null]],
  ['h264_ac3.mp4', [...V, ...A('5.1'), '-c:v', 'libx264', '-c:a', 'ac3'], ['AC-3', null]],
  ['h264_eac3.mp4', [...V, ...A('5.1'), '-c:v', 'libx264', '-c:a', 'eac3'], ['E-AC-3', null]],
  ['prores_pcm.mov', [...V, ...A('stereo'), '-c:v', 'prores_ks', '-c:a', 'pcm_s16le'], ['PCM', 'ProRes']],
  ['h264_alac.mov', [...V, ...A('stereo'), '-c:v', 'libx264', '-c:a', 'alac'], ['ALAC', null]],
  ['aac_only.m4a', [...A('stereo'), '-c:a', 'aac'], [null, null]],
];

let fail = 0;
const blob = (p) => new Blob([readFileSync(p)]);
for (const [name, args, [ba, bv]] of cases) {
  const p = join(dir, name);
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, '-shortest', p]);
  const s = await sniff(blob(p), { hevc: true });
  const ok = s && s.badAudio === ba && s.badVideo === bv;
  if (!ok) fail++;
  console.log(`${name.padEnd(24)} ${ok ? 'ok  ' : 'FAIL'} audio ${JSON.stringify(s && s.audio)} video ${JSON.stringify(s && s.video)} -> ${s && s.badAudio} / ${s && s.badVideo}`);
}
// not a container it reads: no verdict (the browser tries)
const odd = await sniff(new Blob([new Uint8Array(1000)]));
console.log(`unknown bytes            ${odd === null ? 'ok' : 'FAIL'}`);
if (odd !== null) fail++;
// HEVC: played when the browser decodes it, sent to FFmpeg when it does not
const hevcPath = join(dir, 'hevc_aac.mkv');
execFileSync('ffmpeg', ['-v', 'error', '-y', ...V, ...A('stereo'), '-c:v', 'libx265', '-x265-params', 'log-level=none',
  '-c:a', 'aac', '-shortest', hevcPath]);
const withHevc = await sniff(blob(hevcPath), { hevc: true });
const noHevc = await sniff(blob(hevcPath), { hevc: false });
const hevcOk = withHevc && withHevc.badVideo === null && noHevc && noHevc.badVideo === 'HEVC';
console.log(`HEVC with / without      ${hevcOk ? 'ok' : 'FAIL'} ${withHevc && withHevc.badVideo} / ${noHevc && noHevc.badVideo}`);
if (!hevcOk) fail++;

// Matroska chapters (titles in UTF-8), in time order
const meta = join(dir, 'chapters.txt');
writeFileSync(meta, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=400\ntitle=오프닝\n'
  + '[CHAPTER]\nTIMEBASE=1/1000\nSTART=400\nEND=1000\ntitle=Part 2\n');
const chPath = join(dir, 'chapters.mkv');
execFileSync('ffmpeg', ['-v', 'error', '-y', ...V, '-i', meta, '-map', '0', '-map_chapters', '1', '-c:v', 'libx264', chPath]);
const ch = await sniff(blob(chPath));
const chOk = ch && JSON.stringify(ch.chapters) === JSON.stringify([{ t: 0, title: '오프닝' }, { t: 0.4, title: 'Part 2' }]);
console.log(`chapters                 ${chOk ? 'ok' : 'FAIL'} ${JSON.stringify(ch && ch.chapters)}`);
if (!chOk) fail++;

rmSync(dir, { recursive: true, force: true });
console.log(fail ? `\nSNIFF TEST: ${fail} FAILED` : '\nSNIFF TEST: PASS');
process.exit(fail ? 1 : 0);
