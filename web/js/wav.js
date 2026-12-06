// Minimal IEEE-float WAV reader for the pre-built spatial profile.
// Returns { sampleRate, channels: Float32Array[] } without any resampling.
export function parseWavF32(arrayBuffer) {
  const v = new DataView(arrayBuffer);
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');

  let pos = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (pos + 8 <= v.byteLength) {
    const id = tag(pos), size = v.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      fmt = {
        format: v.getUint16(pos + 8, true),
        channels: v.getUint16(pos + 10, true),
        sampleRate: v.getUint32(pos + 12, true),
        bits: v.getUint16(pos + 22, true),
      };
      if (fmt.format === 0xfffe && size >= 40) fmt.format = v.getUint16(pos + 32, true);
    } else if (id === 'data') {
      dataOff = pos + 8;
      dataLen = size;
    }
    pos += 8 + size + (size & 1);
  }
  if (!fmt || dataOff < 0) throw new Error('incomplete WAV');
  if (fmt.format !== 3 || fmt.bits !== 32) throw new Error('profile must be 32-bit float');

  const nch = fmt.channels;
  const frames = Math.floor(dataLen / (4 * nch));
  const channels = Array.from({ length: nch }, () => new Float32Array(frames));
  // copy to an aligned buffer once, then de-interleave (fast for many channels)
  const all = new Float32Array(arrayBuffer.slice(dataOff, dataOff + frames * nch * 4));
  for (let c = 0; c < nch; c++) {
    const ch = channels[c];
    for (let i = 0, o = c; i < frames; i++, o += nch) ch[i] = all[o];
  }
  return { sampleRate: fmt.sampleRate, channels };
}
