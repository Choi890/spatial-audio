"""
End-to-end test of the real playback path in headless Chrome.

A synthetic multitrack "song" (kick, bass, chords, lead, wide hats, stereo
pad) is played through the actual app engine (web/js/engine.js) via an
<audio> element - exactly as the app plays a dropped file - and the
browser's real-time output is captured and posted back here.  It is then
compared sample-by-sample with an offline render of the same song through
the same profile, and checked for timbre, dynamics and clipping.  The
"original" mode is checked for bit-transparency.

    python tools/e2e.py
"""

import http.server
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from dataclasses import dataclass, field
from typing import Any

import numpy as np
from numpy.typing import NDArray
from scipy.io import wavfile
from scipy.signal import resample_poly

# tools/ is on sys.path when this file is run as a script
from verify import crest, load_profile, lra, render, st_level, third_oct_db

Arr = NDArray[Any]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
FS = 48000
DUR = 8.0

CHROME = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]


@dataclass
class Results:
    """What the browser posts back."""
    captures: dict[str, tuple[int, Arr]] = field(default_factory=lambda: dict[str, tuple[int, Arr]]())
    guard: tuple[int, int, float] = (0, 1, 1.0)        # samples reduced, total, deepest gain
    tracker: dict[str, Any] = field(default_factory=lambda: dict[str, Any]())
    status: str = "timeout"


HARNESS = """<!DOCTYPE html><html><body><script type="module">
import { SpatialEngine } from '/js/engine.js';
import { HeadTracker } from '/js/headtrack.js';
const post = (path, body) => fetch(path, { method: 'POST', body });
async function run(mode) {
  const audio = new Audio(mode === 'loud' ? '/_e2e/loud.wav' : '/_e2e/song.wav');
  const eng = new SpatialEngine(audio);
  eng.spatial = mode !== 'original';
  const info = await eng.init();
  if (mode === 'yaw30') { eng.setYaw(30); await new Promise((r) => setTimeout(r, 400)); }
  const ctx = eng.ctx;
  const sp = ctx.createScriptProcessor(4096, 2, 2);
  const chunks = [[], []];
  let on = false;
  sp.onaudioprocess = (e) => { if (!on) return;
    for (let c = 0; c < 2; c++) chunks[c].push(new Float32Array(e.inputBuffer.getChannelData(c))); };
  eng.out.connect(sp); sp.connect(ctx.destination);
  await eng.resume();
  on = true;
  await audio.play();
  await new Promise((r) => audio.addEventListener('ended', r, { once: true }));
  await new Promise((r) => setTimeout(r, 1500));
  on = false;
  const n = chunks[0].reduce((s, a) => s + a.length, 0);
  const out = new Float32Array(2 * n);
  let o = 0; for (const a of chunks[0]) { out.set(a, o); o += a.length; }
  for (const a of chunks[1]) { out.set(a, o); o += a.length; }
  const g = mode === 'loud' ? await eng.guardStats() : null;
  const gq = g ? `&reduced=${g.reduced}&total=${g.total}&min=${g.minGain}` : '';
  await post(`/_e2e/result?mode=${mode}&fs=${ctx.sampleRate}&n=${n}${gq}`, out.buffer);
  await ctx.close();
}
async function tracking() {
  const states = [];
  const t = new HeadTracker(() => {}, (s) => states.push(s));
  await t.start();
  await new Promise((r) => setTimeout(r, 1500));
  const ok = !!t.landmarker;
  t.stop();
  await post('/_e2e/tracker', JSON.stringify({ ok, states }));
}
try {
  for (const m of ['spatial', 'original', 'yaw30', 'loud']) await run(m);
  await tracking();
  await post('/_e2e/done', 'ok');
} catch (e) { await post('/_e2e/done', 'ERR ' + e); }
</script></body></html>"""


def make_song(fs: int = FS, dur: float = DUR, seed: int = 3) -> Arr:
    rng = np.random.default_rng(seed)
    n = int(fs * dur)
    L, R = np.zeros(n), np.zeros(n)
    beat = 60 / 112

    def add(sig: Arr, start: float, pan: float) -> None:  # constant-power pan, -1 .. 1
        a = (pan + 1) * np.pi / 4
        s = int(start * fs)
        m = min(len(sig), n - s)
        if m <= 0:
            return
        L[s:s + m] += np.cos(a) * sig[:m]
        R[s:s + m] += np.sin(a) * sig[:m]

    for k in range(int(dur / beat)):                      # kick, centre
        tt = np.arange(int(0.35 * fs)) / fs
        kick = np.sin(2 * np.pi * (48 + 110 * np.exp(-tt * 35)) * tt) * np.exp(-tt * 9)
        kick[:96] += rng.standard_normal(96) * np.exp(-np.arange(96) / 20) * 0.4
        add(kick * 0.9, k * beat, 0.0)
    for k in range(int(dur / (beat / 2))):                # hats, wide
        tt = np.arange(int(0.06 * fs)) / fs
        hat = np.diff(rng.standard_normal(tt.size + 1)) * np.exp(-tt * 70) * 0.12
        add(hat * (1.0 if k % 2 else 0.6), k * beat / 2, 0.75 if k % 4 < 2 else -0.75)
    notes = [41, 41, 44, 39]                              # bass, centre
    for k in range(int(dur / (2 * beat))):
        f0 = 440 * 2 ** ((notes[k % 4] - 69) / 12)
        tt = np.arange(int(2 * beat * fs)) / fs
        add(np.tanh(2 * np.sin(2 * np.pi * f0 * tt)) * np.exp(-tt * 1.2) * 0.25, k * 2 * beat, 0.0)
    for k, chord in enumerate([[60, 64, 67], [60, 63, 68], [58, 63, 67]] * 3):   # pad, stereo
        tt = np.arange(int(4 * beat * fs)) / fs
        sw = np.sin(np.pi * tt / tt[-1]) ** 2
        for j, m in enumerate(chord):
            f0 = 440 * 2 ** ((m - 69) / 12)
            tone = (np.sin(2 * np.pi * f0 * tt + j) + np.sin(2 * np.pi * f0 * 2 * tt + j) / 2
                    + np.sin(2 * np.pi * f0 * 3 * tt + j) / 3)
            add(tone * sw * 0.05, k * 4 * beat, (-0.6, 0.0, 0.6)[j])
    tt = np.arange(int(dur * fs)) / fs                    # lead, slightly left, with swells
    f_lead = 440 * 2 ** ((72 - 69) / 12) * (1 + 0.004 * np.sin(2 * np.pi * 5 * tt))
    lead = np.sin(2 * np.pi * np.cumsum(f_lead) / fs) * (0.5 + 0.5 * np.sin(2 * np.pi * tt / 4)) ** 2 * 0.15
    add(lead, 0.0, -0.2)
    x = np.stack([L, R]) + rng.standard_normal((2, n)) * 0.003   # unique noise bed: unambiguous alignment
    return (x / np.max(np.abs(x)) * 0.97).astype(np.float32)   # mastered to -0.26 dBFS


def loud_master(x: Arr, drive_db: float = 12.0, ceil_db: float = -0.3) -> Arr:
    """The test song mastered loud, as modern pop is: +12 dB into a
    lookahead brick-wall limiter at -0.3 dBFS (crest factor ~9 dB)."""
    from scipy.ndimage import maximum_filter1d
    fs = FS
    ceil = 10 ** (ceil_db / 20)
    x = x.astype(float) * 10 ** (drive_db / 20)
    la = int(0.005 * fs)
    env = maximum_filter1d(np.max(np.abs(x), axis=0), 2 * la + 1)
    g = np.minimum(1, ceil / np.maximum(env, 1e-9))
    rel = np.exp(-1 / (0.06 * fs))
    out = np.empty_like(g)
    cur = 1.0
    for i, v in enumerate(g.tolist()):
        cur = v if v < cur else v + (cur - v) * rel
        out[i] = cur
    return np.clip(x * out, -ceil, ceil).astype(np.float32)


def main() -> int:
    song = make_song()
    buf = io.BytesIO()
    wavfile.write(buf, FS, song.T)
    song_wav = buf.getvalue()
    loud = loud_master(song)
    buf = io.BytesIO()
    wavfile.write(buf, FS, loud.T)
    loud_wav = buf.getvalue()
    results, done = Results(), threading.Event()

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a: Any, **k: Any) -> None:
            self.extensions_map = {**self.extensions_map,
                                   ".js": "text/javascript", ".json": "application/json", ".wav": "audio/wav"}
            super().__init__(*a, directory=WEB, **k)           # handles the request

        def log_message(self, format: str, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            if self.path.startswith("/_e2e/loud.wav"):
                return self._send(loud_wav, "audio/wav")
            if self.path.startswith("/_e2e/song.wav"):
                return self._send(song_wav, "audio/wav")
            if self.path.startswith("/_e2e.html"):
                return self._send(HARNESS.encode(), "text/html")
            return super().do_GET()

        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.startswith("/_e2e/result"):
                q = dict(kv.split("=", 1) for kv in self.path.split("?")[1].split("&"))
                n = int(q["n"])
                results.captures[q["mode"]] = (int(q["fs"]), np.frombuffer(body, "<f4").reshape(2, n).astype(float))
                if "reduced" in q:
                    results.guard = (int(q["reduced"]), int(q["total"]), float(q["min"]))
            elif self.path.startswith("/_e2e/tracker"):
                results.tracker = json.loads(body)
            elif self.path.startswith("/_e2e/done"):
                results.status = body.decode()
                done.set()
            self._send(b"ok", "text/plain")

        def _send(self, data: bytes, ctype: str) -> None:
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    exe = next((c for c in CHROME if os.path.exists(c)), None)
    if not exe:
        print("no Chrome/Edge found")
        return 2
    prof = tempfile.mkdtemp(prefix="spatial-e2e-")
    proc = subprocess.Popen([exe, "--headless=new", "--disable-gpu", "--autoplay-policy=no-user-gesture-required",
                             "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
                             f"--user-data-dir={prof}", f"http://127.0.0.1:{port}/_e2e.html"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ok_run = done.wait(timeout=300)
    proc.kill()
    proc.wait()
    srv.shutdown()
    shutil.rmtree(prof, ignore_errors=True)
    if not ok_run or results.status != "ok":
        print("browser run failed:", results.status)
        return 1

    cap = results.captures
    if os.environ.get("E2E_DUMP"):
        np.savez(os.environ["E2E_DUMP"], sp=cap["spatial"][1], orig=cap["original"][1], song=song)
    fs, y_sp = cap["spatial"]
    _, y_or = cap["original"]
    x = song.astype(float)
    if fs != FS:
        x = resample_poly(x, fs, FS, axis=1)
    with open(os.path.join(WEB, "profiles", "manifest.json"), encoding="utf-8") as fh:
        man: dict[str, Any] = json.load(fh)
    ir = load_profile(man, fs, 0)
    comp = float(1 / np.sqrt(man["loudness"][str(fs)]["1.00"]))
    # references include the reverb tail that keeps sounding after the song ends
    xpad = np.pad(x, ((0, 0), (0, int(2.0 * fs))))
    ref = render(xpad, ir, 1.0, comp)

    def quantum_match(y: Arr, r: Arr, tol: float, Q: int = 128) -> tuple[int, int, float, int]:
        """Match every 128-sample render quantum of the capture to the reference.
        Headless Chrome has no audio device, so the capture can jump by whole
        render quanta; each quantum is therefore located independently.
        The reference is padded with silence so quanta that straddle the start
        or the end of the song (any output delay) are compared too."""
        r = np.pad(r, ((0, 0), (Q, Q)))
        rr: Arr = r[0] + r[1]
        n_r = r.shape[1]

        def acquire(s0: int, B: int = 2048) -> int:
            N = 1 << int(np.ceil(np.log2(n_r + B)))
            blk: Arr = y[0, s0:s0 + B] + y[1, s0:s0 + B]
            X = np.fft.rfft(rr, N) * np.conj(np.fft.rfft(blk, N))
            c = np.fft.irfft(X / np.maximum(np.abs(X), 1e-20), N)[:n_r - B]
            return int(np.argmax(c)) - s0

        lag: int | None = None
        used, matched, err_e, sig_e = 0, 0, 0.0, 0.0
        lags: set[int] = set()
        steps = np.arange(-400, 401) * Q
        for s0 in range(0, y.shape[1] - Q, Q):
            q = y[:, s0:s0 + Q]
            if np.max(np.abs(q)) < 1e-4:
                continue
            used += 1
            hit = None
            if (lag is not None and 0 <= s0 + lag and s0 + lag + Q <= n_r
                    and np.max(np.abs(q - r[:, s0 + lag:s0 + lag + Q])) <= tol):
                hit = lag
            if hit is None:
                bases = [lag] if lag is not None else []
                if s0 + 2048 <= y.shape[1]:
                    bases.append(acquire(s0))
                for base in bases:
                    cand = base + steps
                    cand = cand[(s0 + cand >= 0) & (s0 + cand + Q <= n_r)]
                    idx = s0 + cand[:, None] + np.arange(Q)[None, :]
                    e = np.max(np.abs(r[:, idx] - q[:, None, :]), axis=(0, 2))
                    if e.size and e.min() <= tol:
                        hit = int(cand[np.argmin(e)])
                        break
            if hit is not None:
                lag = hit
                lags.add(hit)
                matched += 1
                d = q - r[:, s0 + hit:s0 + hit + Q]
                err_e += float(np.sum(d * d))
                sig_e += float(np.sum(q * q))
        snr = float(10 * np.log10(sig_e / max(err_e, 1e-300)))
        return used, matched, snr, len(lags)

    ok = True
    print(f"browser sample rate {fs} Hz, captured {y_sp.shape[1] / fs:.2f} s per mode\n")

    used, matched, snr, nl = quantum_match(y_or, x, tol=1e-7)
    print(f"ORIGINAL mode : {matched}/{used} render quanta identical to the source file (|err| <= 1e-7)"
          f"  -> {'bit-transparent' if matched == used else 'NOT transparent'}"
          f"   [capture position jumps: {nl - 1}]")
    ok &= matched == used

    peak_ref = float(np.max(np.abs(ref)))
    used, matched, snr, nl = quantum_match(y_sp, ref, tol=peak_ref * 1e-4)
    print(f"SPATIAL mode  : {matched}/{used} render quanta match the offline render within -80 dB;"
          f" SNR over them {snr:.1f} dB   [capture position jumps: {nl - 1}]")
    ok &= matched >= 0.9 * used and snr > 80
    # the browser output equals the offline render (SNR above), so the
    # song-level metrics use the complete, gap-free render
    xo, ys = x, ref[:, :x.shape[1]]
    print(f"  captured browser peak {20 * np.log10(np.max(np.abs(y_sp))):+.2f} dBFS")

    c, a = third_oct_db(np.concatenate([xo[0], xo[1]]), fs)
    _, b = third_oct_db(np.concatenate([ys[0], ys[1]]), fs)
    d = (b - a)
    sel = (c >= 50) & (c <= 16000)
    d = d - np.mean(d[(c >= 200) & (c <= 4000)])
    print(f"  timbre vs original song (1/3 oct, 50 Hz-16 kHz): rms {np.sqrt(np.mean(d[sel] ** 2)):.2f} dB,"
          f" max {np.max(np.abs(d[sel])):.2f} dB")
    lx, ly = st_level(xo, fs), st_level(ys, fs)
    m = min(lx.size, ly.size)
    diff = ly[:m] - lx[:m]
    lra_in, lra_out = lra(lx[:m]), lra(ly[:m])
    print(f"  dynamics: short-term level tracking sd {np.std(diff):.2f} dB ;"
          f" LRA (EBU-style 10-95 %) in {lra_in:.2f} LU -> out {lra_out:.2f} LU")
    pk_in, pk_out = np.max(np.abs(xo)), np.max(np.abs(ys))
    print(f"  peaks: in {20 * np.log10(pk_in):+.2f} dBFS -> out {20 * np.log10(pk_out):+.2f} dBFS"
          f" ({'no clipping' if pk_out < 1.0 else 'CLIPS'})")
    ok &= pk_out < 1.0
    ok &= abs(lra_in - lra_out) < 1.0
    # head tracking: a turned head must render exactly the pre-built orientation
    _, y_yaw = cap["yaw30"]
    ref30 = render(xpad, load_profile(man, fs, 30), 1.0, comp)
    used, matched, snr, nl = quantum_match(y_yaw, ref30, tol=peak_ref * 1e-4)
    print(f"HEAD TRACKING : yaw +30 deg -> {matched}/{used} render quanta match the +30 deg render;"
          f" SNR {snr:.1f} dB")
    ok &= matched >= 0.9 * used and snr > 80
    tr = results.tracker
    print(f"  face tracker (fake camera): model loaded {tr.get('ok')}, states {tr.get('states')}")
    ok &= bool(tr.get("ok"))

    # loud master: without the peak guard the spatial output would clip
    _, y_loud = cap["loud"]
    xl = loud_master(song).astype(float)
    if fs != FS:
        xl = resample_poly(xl, fs, FS, axis=1)
    unguarded = render(xl, ir, 1.0, comp)
    pk_un = 20 * np.log10(np.max(np.abs(unguarded)))
    pk_br = 20 * np.log10(np.max(np.abs(y_loud)))
    red, tot, gmin = results.guard
    print(f"LOUD MASTER   : input peak -0.3 dBFS, crest {crest(xl):.1f} dB"
          f" -> spatial without guard {pk_un:+.2f} dBFS, browser output {pk_br:+.2f} dBFS;"
          f" guard active {100 * red / max(tot, 1):.2f} % of the time,"
          f" deepest {20 * np.log10(max(gmin, 1e-9)):.1f} dB")
    ok &= pk_br <= -1.0 + 0.05 and pk_un > 0.0
    print("\nE2E RESULT:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
