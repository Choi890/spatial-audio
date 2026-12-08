"""
Test of the video player: the film renderer, the FFmpeg server path, the UI.

  engine     the real film engine (web/js/cinema-engine.js) in headless Chrome,
             fed through a <video> element like the app:
               - 7.1 and 5.1 walk: one channel at a time, each must come from
                 its own side (level difference between the ears, ILD);
               - head tracking: turned 30 deg left, the centre moves right;
               - stereo upmix: the worklet's taps (front L/R, centre,
                 ambience L/R) for a centred, a hard-left and an uncorrelated
                 signal;
               - loudness: spatial vs original within a few dB;
               - transport: play / pause / seek leave no clicks.
  server     server.js + media.js with FFmpeg: an MKV with H.264, AC-3 5.1
             and SRT subtitles becomes MP4 + 6-channel FLAC + WebVTT; HDR10
             HEVC is kept for a browser that decodes HEVC Main 10 and
             tone-mapped to SDR H.264 otherwise; Range requests work.
  ui         the app page: the music / video tabs, a dropped film plays
             with sound, key D, leaving the tab pauses the film.

    python tools/cinema_test.py
"""

import http.client
import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import unquote, urlsplit

import numpy as np
from numpy.typing import NDArray
from scipy.io import wavfile
from scipy.signal import butter, sosfilt, sosfiltfilt

Arr = NDArray[Any]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
FS = 48000
SEG = 0.8                      # s per channel in the walk
CHROME = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]
NAMES = {8: ["L", "R", "C", "LFE", "BL", "BR", "SL", "SR"], 6: ["L", "R", "C", "LFE", "SL", "SR"]}

ENGINE_PAGE = r"""<!DOCTYPE html><html><body><script type="module">
import { CinemaEngine } from '/js/cinema-engine.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (p, b) => fetch(p, { method: 'POST', body: b });
const REC = `registerProcessor('rec', class extends AudioWorkletProcessor {
  process(ins) { const i = ins[0]; if (i.length) this.port.postMessage(i.map((c) => c.slice())); return true; } });`;
try {
  const jobs = await (await fetch('/_t/jobs.json')).json();
  for (const job of jobs) {
    const v = document.createElement('video');
    v.src = '/_t/' + job.file;
    document.body.append(v);
    const eng = new CinemaEngine(v);
    eng.setSpatial(!job.original);
    await eng.init();
    const ctx = eng.ctx;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([REC], { type: 'text/javascript' })));
    const nch = job.tap ? 5 : 2;
    const rec = new AudioWorkletNode(ctx, 'rec',
      { numberOfInputs: 1, numberOfOutputs: 0, channelCount: nch,
        channelCountMode: 'explicit', channelInterpretation: 'discrete' });
    const chunks = Array.from({ length: nch }, () => []);
    let on = false;
    rec.port.onmessage = (e) => { if (on) e.data.forEach((c, k) => chunks[k].push(c)); };
    (job.tap ? eng.upmix : eng.out).connect(rec);
    eng.setYaw(job.yaw || 0);
    await eng.resume();
    on = true;
    if (job.transport) {          // the app's play / pause / seek sequence (video.js)
      await eng.hold(); await v.play(); eng.open();
      await sleep(1500);
      await eng.fadeOut(); v.pause();
      await sleep(400);
      await eng.hold(); await v.play(); eng.open();
      await sleep(1000);
      await eng.fadeOut(); await eng.hold(); v.currentTime = 0.5; eng.open();
      await sleep(1200);
      await eng.fadeOut(); v.pause();
      await sleep(300);
    } else {
      await v.play();
      await new Promise((r) => v.addEventListener('ended', r, { once: true }));
      await sleep(300);
    }
    on = false;
    const n = chunks[0].reduce((s, a) => s + a.length, 0);
    const out = new Float32Array(nch * n);
    chunks.forEach((list, k) => { let o = k * n; for (const a of list) { out.set(a, o); o += a.length; } });
    const lay = encodeURIComponent(JSON.stringify(eng.layoutInfo()));
    await post(`/_t/res?name=${job.name}&n=${n}&c=${nch}&layout=${lay}`, out.buffer);
    await ctx.close();
    v.remove();
  }
  await post('/_t/done', 'ok');
} catch (e) { await post('/_t/done', 'ERR ' + e); }
</script></body></html>"""

# runs in the app page before the app
UI_DRIVER = r"""<script>
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUTS = [];
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (d, ...r) {
  if (d instanceof AudioDestinationNode) OUTS.push(this);
  return connect.call(this, d, ...r);
};
window.addEventListener('load', async () => {
  const $ = (id) => document.getElementById(id);
  const r = {};
  try {
    localStorage.clear();
    r.startMode = document.body.dataset.mode;
    $('tab-video').click();
    await sleep(100);
    r.mode = document.body.dataset.mode;
    r.videoShown = !$('video-panel').hidden;
    r.musicHidden = $('music-panel').hidden;
    r.footVideo = !$('video-foot').hidden && $('music-foot').hidden;
    const b = await (await fetch('/_t/ui.mp4')).blob();
    const dt = new DataTransfer();
    dt.items.add(new File([b], 'Test Film.mp4', { type: 'video/mp4' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt }));
    const v = $('video');
    const t0 = performance.now();
    while (v.currentTime < 1.5 && performance.now() - t0 < 15000) await sleep(50);
    r.playing = !v.paused && v.currentTime >= 1.5;
    r.title = $('v-title').textContent;
    r.badges = [...$('v-badges').children].map((s) => s.textContent);
    r.layout = $('v-layout').textContent;
    const out = OUTS[OUTS.length - 1];
    if (out) {
      const an = new AnalyserNode(out.context, { fftSize: 8192 });
      out.connect(an);
      await sleep(250);
      const x = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(x);
      r.rms = Math.sqrt(x.reduce((s, a) => s + a * a, 0) / x.length);
    }
    document.body.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD', bubbles: true }));
    await sleep(50);
    r.dialog = [...$('v-dialog').children].find((x) => x.classList.contains('on')).dataset.v;
    // a damaged stretch: the player must get past it, not stop
    const bad = await (await fetch('/_t/bad.mp4')).blob();
    const dt2 = new DataTransfer();
    dt2.items.add(new File([bad], 'Damaged.mp4', { type: 'video/mp4' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt2 }));
    const t1 = performance.now();
    while (v.currentTime < 1 && performance.now() - t1 < 15000) await sleep(50);
    v.currentTime = 9;
    let errors = 0;
    v.addEventListener('error', () => errors++);
    while (v.currentTime < 24 && performance.now() - t1 < 40000) await sleep(100);
    r.pastDamage = v.currentTime >= 24 && !v.paused;
    r.damageErrors = errors;
    // a season folder: two episodes, a CP949 SAMI for one, an ASS paired by number for the other
    const ep = await (await fetch('/_t/ui.mp4')).blob();
    const dt3 = new DataTransfer();
    for (const [name, url] of [['Show S01E02.mp4', ''], ['Show - 02.eng.ass', '/_t/ep2.ass'],
      ['Show S01E01.smi', '/_t/ep1.smi'], ['Show S01E01.mp4', '']]) {
      dt3.items.add(new File([url ? await (await fetch(url)).blob() : ep], name));
    }
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt3 }));
    const cue = async (title) => {
      const t2 = performance.now();
      while (performance.now() - t2 < 15000) {
        const tr = [...v.textTracks].find((x) => x.mode === 'showing');
        if ($('v-title').textContent === title && tr && tr.activeCues && tr.activeCues.length) {
          return { label: tr.label, text: tr.activeCues[0].text };
        }
        await sleep(100);
      }
      return null;
    };
    r.ep1 = await cue('Show S01E01');
    r.list = [...$('v-list').children]
      .map((li) => li.querySelector('.t').textContent + (li.classList.contains('cur') ? '*' : ''));
    r.nextShown = !$('v-next').hidden && !$('v-next').disabled;
    v.currentTime = Math.max(0, v.duration - 0.4);  // the end: the next episode follows
    r.ep2 = await cue('Show S01E02');
    r.listAfter = [...$('v-list').children].findIndex((li) => li.classList.contains('cur'));
    r.ep2dbg = { title: $('v-title').textContent, t: v.currentTime, d: v.duration, ended: v.ended, paused: v.paused,
      msg: $('v-msg-text').textContent,
      tracks: [...v.textTracks].map((x) => `${x.label}:${x.mode}:${x.cues ? x.cues.length : -1}`) };
    $('tab-music').click();
    await sleep(400);
    r.pausedOnLeave = v.paused;
    r.backToMusic = document.body.dataset.mode === 'music' && !$('music-panel').hidden && $('video-panel').hidden;
    r.savedTab = localStorage.getItem('spatial.tab');
  } catch (e) { r.error = String(e); }
  await fetch('/_t/done', { method: 'POST', body: JSON.stringify(r) });
});
</script>"""


@dataclass
class Capture:
    """One recorded engine run."""
    y: Arr
    layout: dict[str, Any]


@dataclass
class Page:
    """What a page posts back."""
    caps: dict[str, Capture] = field(default_factory=lambda: dict[str, Capture]())
    status: str = "timeout"


# ---------------------------------------------------------------- test media
def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


def read(path: str) -> bytes:
    with open(path, "rb") as f:
        return f.read()


def band_noise(n: int, lo: float, hi: float, rng: np.random.Generator) -> Arr:
    s = sosfiltfilt(butter(4, (lo, hi), btype="bandpass", fs=FS, output="sos"), rng.standard_normal(n))
    return s / np.std(s)


def fade(n: int, on: float) -> Arr:
    env = np.minimum(1.0, np.minimum(np.arange(n), n - np.arange(n)) / (0.03 * FS))
    env[int(on * FS):] = 0
    return env


def to_mp4(x: Arr, layout: str, path: str) -> None:
    """Channels x samples -> MP4 with FLAC (which Chrome decodes in any channel count)."""
    w = path + ".wav"
    wavfile.write(w, FS, x.T.astype(np.float32))
    ffmpeg("-i", w, "-af", f"aformat=channel_layouts={layout}", "-c:a", "flac", path)
    os.remove(w)


def walk_file(n: int, layout: str, path: str) -> None:
    """Each channel alone for SEG s, in order; the LFE gets a 30-100 Hz band."""
    rng = np.random.default_rng(1)
    m = int(FS * SEG)
    x = np.zeros((n, m * n))
    for k in range(n):
        band = (30.0, 100.0) if (n >= 6 and k == 3) else (300.0, 5000.0)
        x[k, k * m:(k + 1) * m] = band_noise(m, *band, rng) * 0.05 * fade(m, 0.6)
    to_mp4(x, layout, path)


def upmix_file(path: str) -> None:
    """Stereo: centred (L = R), hard left, uncorrelated, SEG*1.5 s each."""
    rng = np.random.default_rng(2)
    m = int(FS * SEG * 1.5)
    env = fade(m, SEG * 1.3) * 0.08
    c = band_noise(m, 200, 6000, rng) * env
    x = np.zeros((2, 3 * m))
    x[:, :m] = c
    x[0, m:2 * m] = band_noise(m, 200, 6000, rng) * env
    x[0, 2 * m:] = band_noise(m, 200, 6000, rng) * env
    x[1, 2 * m:] = band_noise(m, 200, 6000, rng) * env
    to_mp4(x, "stereo", path)


def mix_file(path: str) -> None:
    """Stereo music-like: half shared, half decorrelated, 4 s."""
    rng = np.random.default_rng(3)
    m = 4 * FS
    s = band_noise(m, 60, 12000, rng)
    x = np.stack([s + band_noise(m, 60, 12000, rng), s + band_noise(m, 60, 12000, rng)]) * 0.05 * fade(m, 3.9)
    to_mp4(x, "stereo", path)


def sine_file(path: str) -> None:
    """Stereo 440 Hz at -14 dBFS, 5 s: the transport test (no energy above 12 kHz)."""
    t = np.arange(5 * FS) / FS
    s = 0.2 * np.sin(2 * np.pi * 440 * t)
    to_mp4(np.stack([s, s]), "stereo", path)


# ---------------------------------------------------------------- browser
def chrome() -> str:
    exe = next((c for c in CHROME if os.path.exists(c)), None)
    if not exe:
        sys.exit("Chrome / Edge not found")
    return exe


PROXY_ERRORS: list[str] = []


def upstream(method: str, url: str, data: bytes | None, headers: dict[str, str],
             timeout: float) -> http.client.HTTPResponse:
    """A request to the local server. Under load, Windows now and then drops a SYN on the
    loopback (seen from an unrelated process too: connect fails after 21 s with WinError
    10060); a short connect timeout and a new connection (a new port) get past it."""
    u = urlsplit(url)
    path = u.path + (f"?{u.query}" if u.query else "")
    for tries in range(5):
        c = http.client.HTTPConnection(u.hostname or "127.0.0.1", u.port, timeout=3)
        try:
            c.connect()
        except (TimeoutError, ConnectionError):
            c.close()
            if tries == 4:
                raise
            continue
        assert c.sock is not None
        c.sock.settimeout(timeout)
        c.request(method, path, body=data, headers={**headers, "Connection": "close"})
        return c.getresponse()
    raise TimeoutError(url)


def serve(files: dict[str, bytes], page: str, inject: str | None,
          api: str | None = None, wait: float = 180, autoplay: bool = True) -> tuple[Page, str]:
    """Serves web/ plus test files (and /api/ from a running server.js); returns the page result and the done-body."""
    result, done = Page(), threading.Event()
    body: list[str] = ["timeout"]
    step: list[str] = [""]                   # the page's last progress note: where a timeout stopped

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a: Any, **k: Any) -> None:
            self.extensions_map = {**self.extensions_map, ".js": "text/javascript", ".json": "application/json",
                                   ".wav": "audio/wav", ".mp4": "video/mp4"}
            super().__init__(*a, directory=WEB, **k)

        def log_message(self, format: str, *args: Any) -> None:
            pass

        def _proxy(self, method: str) -> None:
            n = int(self.headers.get("Content-Length") or 0)
            data = self.rfile.read(n) if n else None
            hdrs = {k: v for k, v in self.headers.items() if k.lower() in ("range", "content-type")}
            r: Any
            try:
                r = upstream(method, f"{api}{self.path}", data, hdrs, 600)
            except OSError as e:                 # the server did not answer: say so (and remember it)
                PROXY_ERRORS.append(f"{time.strftime('%X')} {method} {self.path[:60]}: {e!r}")
                self.send_error(502, str(e))
                return
            try:
                with r:
                    self.send_response(int(r.status))
                    for k, v in r.headers.items():
                        if k.lower() in ("content-type", "content-range", "accept-ranges", "content-length"):
                            self.send_header(k, v)
                    self.end_headers()
                    # passed on as it comes: /live grows while FFmpeg writes (without a length,
                    # the end of the connection ends it: HTTP/1.0)
                    while chunk := r.read1(1 << 16):
                        self.wfile.write(chunk)
            except OSError:
                pass

        def do_DELETE(self) -> None:
            if api and self.path.startswith("/api/"):
                return self._proxy("DELETE")

        def do_PUT(self) -> None:          # the film's slices
            if api and self.path.startswith("/api/"):
                return self._proxy("PUT")

        def do_GET(self) -> None:
            if api and self.path.startswith("/api/"):
                return self._proxy("GET")
            if self.path.startswith("/_t/"):
                ctype = "video/mp4" if self.path.endswith(".mp4") else "application/json"
                return self._send(files[self.path[4:]], ctype)
            if self.path.startswith("/p.html"):
                return self._send(page.encode(), "text/html")
            if inject and self.path.startswith("/index.html"):
                with open(os.path.join(WEB, "index.html"), encoding="utf-8") as f:
                    html = f.read().replace("<head>", "<head>" + inject, 1)
                return self._send(html.encode(), "text/html")
            return super().do_GET()

        def do_POST(self) -> None:
            if api and self.path.startswith("/api/"):
                return self._proxy("POST")
            data = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.startswith("/_t/res"):
                q = dict(kv.split("=", 1) for kv in self.path.split("?")[1].split("&"))
                y = np.frombuffer(data, "<f4").reshape(int(q["c"]), int(q["n"])).astype(float)
                result.caps[q["name"]] = Capture(y, json.loads(unquote(q["layout"])))
            elif self.path.startswith("/_t/step"):
                step[0] = data.decode()
            elif self.path.startswith("/_t/done"):
                body[0] = data.decode()
                done.set()
            self._send(b"ok", "text/plain")

        def _send(self, data: bytes, ctype: str) -> None:
            try:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except ConnectionError:
                pass

    class Server(http.server.ThreadingHTTPServer):
        # the page opens many connections at once (four slices, status, the live stream, a new
        # film replacing the last): the default queue of 5 refuses some ("Failed to fetch")
        request_queue_size = 128
        daemon_threads = True

        def handle_error(self, request: Any, client_address: Any) -> None:
            pass

    srv = Server(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    prof = tempfile.mkdtemp(prefix="spatial-cinema-")
    url = f"http://127.0.0.1:{srv.server_address[1]}/{'index.html' if inject else 'p.html'}"
    policy = ["--autoplay-policy=no-user-gesture-required"] if autoplay else []
    proc = subprocess.Popen([chrome(), "--headless=new", "--disable-gpu", *policy,
                             f"--user-data-dir={prof}", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    done.wait(timeout=wait)
    proc.kill()
    proc.wait()
    srv.shutdown()
    shutil.rmtree(prof, ignore_errors=True)
    if not done.is_set() and step[0]:
        body[0] = f"timeout after: {step[0]}"
    result.status = body[0] if not inject else "ok"
    return result, body[0]


# ---------------------------------------------------------------- analysis
def mark(ok: bool) -> str:
    return "  ok" if ok else "  FAIL"


def start(y: Arr) -> int:
    return int(np.argmax(np.max(np.abs(y), axis=0) > 1e-4))


def ild(seg: Arr) -> float:
    el, er = float(np.mean(seg[0] ** 2)), float(np.mean(seg[1] ** 2))
    return float(10 * np.log10((el + 1e-20) / (er + 1e-20)))


def level(seg: Arr) -> float:
    return float(10 * np.log10(np.mean(seg ** 2) + 1e-20))


def itd(seg: Arr) -> float:
    """Interaural time difference in us, + = the left ear leads (cross-correlation within +-1 ms)."""
    m = FS // 1000
    a, b = seg[0][m:-m], seg[1]
    c = np.correlate(b, a, "valid")
    return float((np.argmax(c) - m) / FS * 1e6)


Row = tuple[str, float, float, float]


def walk(cap: Capture, n: int, span: float = SEG) -> list[Row]:
    """(name, level dB, ILD dB, ITD us) for each channel slot."""
    i0 = start(cap.y)
    rows: list[Row] = []
    for k in range(n):
        a = i0 + int(k * span * FS)
        seg = cap.y[:, a + int(0.1 * FS):a + int(0.5 * FS)]
        rows.append((NAMES[n][k], level(seg), ild(seg), itd(seg)))
    return rows


def walk_ok(rows: list[Row]) -> list[str]:
    """Each channel from its side: front L/R lateral, C central, surrounds arrive with a larger time difference."""
    d = {name: (lv, i) for name, lv, i, _ in rows}
    t = {name: x for name, _, _, x in rows}
    bad: list[str] = []
    if not d["L"][1] > 3:
        bad.append(f"L ILD {d['L'][1]:+.1f}")
    if not d["R"][1] < -3:
        bad.append(f"R ILD {d['R'][1]:+.1f}")
    if not abs(d["C"][1]) < 1.5:
        bad.append(f"C ILD {d['C'][1]:+.1f}")
    if not (t["SL"] > t["L"] > 100 and t["SR"] < t["R"] < -100):
        bad.append(f"ITD L {t['L']:+.0f} SL {t['SL']:+.0f} R {t['R']:+.0f} SR {t['SR']:+.0f} us")
    if not d["LFE"][0] > d["C"][0] - 20:
        bad.append(f"LFE level {d['LFE'][0]:.1f} dB")
    return bad


def click_quanta(y: Arr) -> tuple[int, float]:
    """Render quanta with energy above 12 kHz (the input has none): count above -60 dB, worst in dB re signal."""
    h = sosfilt(butter(8, 12000, btype="high", fs=FS, output="sos"), y, axis=1)
    q = 128
    nq = h.shape[1] // q
    e_hf = np.sum(h[:, :nq * q].reshape(2, nq, q) ** 2, axis=(0, 2))
    e_all = np.sum(y[:, :nq * q].reshape(2, nq, q) ** 2, axis=(0, 2))
    r = 10 * np.log10(e_hf / (np.mean(e_all) + 1e-30) + 1e-30)
    return int(np.sum(r > -60)), float(r.max())


# ---------------------------------------------------------------- 1. engine
def test_engine(tmp: str) -> bool:
    walk_file(8, "7.1", os.path.join(tmp, "w71.mp4"))
    walk_file(6, "5.1(side)", os.path.join(tmp, "w51.mp4"))
    upmix_file(os.path.join(tmp, "up.mp4"))
    mix_file(os.path.join(tmp, "mix.mp4"))
    sine_file(os.path.join(tmp, "sine.mp4"))
    jobs: list[dict[str, Any]] = [
        {"name": "w71", "file": "w71.mp4"},
        {"name": "w51", "file": "w51.mp4"},
        {"name": "w71yaw", "file": "w71.mp4", "yaw": 30},
        {"name": "up", "file": "up.mp4", "tap": "upmix"},
        {"name": "mix", "file": "mix.mp4"},
        {"name": "mixdry", "file": "mix.mp4", "original": True},
        {"name": "transport", "file": "sine.mp4", "transport": True},
    ]
    files = {f: read(os.path.join(tmp, f)) for f in {str(j["file"]) for j in jobs}}
    files["jobs.json"] = json.dumps(jobs).encode()
    page, status = serve(files, ENGINE_PAGE, None)
    if status != "ok":
        print(f"ENGINE: browser run failed: {status}")
        return False
    ok = True
    for name, n in [("w71", 8), ("w51", 6)]:
        cap = page.caps[name]
        rows = walk(cap, n)
        bad = walk_ok(rows) if cap.layout.get("channels") == n else [f"detected {cap.layout}"]
        ok &= not bad
        print(f"{name} ({cap.layout.get('name')}): " + ", ".join(f"{k} {i:+.1f} dB/{t:+.0f} us" for k, _, i, t in rows)
              + (f"  FAIL {bad}" if bad else "  ok"))
    c0 = walk(page.caps["w71"], 8)[2][2]
    c30 = walk(page.caps["w71yaw"], 8)[2][2]
    anchored = c30 < -3
    ok &= anchored
    print(f"head turned 30 deg left: centre ILD {c0:+.1f} -> {c30:+.1f} dB"
          f" (expected clearly right: the screen stays put){mark(anchored)}")

    up = page.caps["up"]
    i0, m = start(up.y), int(FS * SEG * 1.5)
    share: list[Arr] = []
    for k in range(3):
        seg = up.y[:, i0 + k * m + int(0.2 * FS):i0 + k * m + int(1.0 * FS)]
        e = np.mean(seg ** 2, axis=1)
        share.append(e / np.sum(e))
    centre, left, amb = share
    up_ok = up.layout.get("upmix") is True and centre[2] > 0.7 and left[0] > 0.7 and amb[3] + amb[4] > 0.4
    ok &= up_ok
    names = ["fL", "fR", "C", "aL", "aR"]

    def fmt(s: Arr) -> str:
        return " ".join(f"{n} {v * 100:.0f}%" for n, v in zip(names, s))
    print(f"upmix centred : {fmt(centre)}\n      left    : {fmt(left)}\n      uncorr  : {fmt(amb)}"
          + ("  ok" if up_ok else "  FAIL"))

    wet, dry = page.caps["mix"].y, page.caps["mixdry"].y
    lw = level(wet[:, start(wet) + FS:start(wet) + 3 * FS])
    ld = level(dry[:, start(dry) + FS:start(dry) + 3 * FS])
    loud_ok = abs(lw - ld) < 3
    ok &= loud_ok
    print(f"loudness: spatial {lw:.1f} dB vs original {ld:.1f} dB ({lw - ld:+.1f} dB){mark(loud_ok)}")

    tr = page.caps["transport"].y
    clicks, worst = click_quanta(tr[:, start(tr):])
    tr_ok = clicks == 0
    ok &= tr_ok
    print(f"transport play/pause/seek: {clicks} quanta with clicks, worst HF {worst:.1f} dB{mark(tr_ok)}")
    return ok


# ---------------------------------------------------------------- 2. server
def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def get_url(url: str, data: bytes | None = None, method: str | None = None,
            headers: dict[str, str] | None = None) -> tuple[int, bytes, dict[str, str]]:
    with upstream(method or ("POST" if data is not None else "GET"), url, data, headers or {}, 60) as r:
        body = r.read()
        if r.status >= 400:
            raise urllib.error.HTTPError(url, r.status, r.reason, r.headers, None)
        return int(r.status), body, dict(r.headers)


def ffprobe(path: str) -> list[dict[str, Any]]:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", path],
                         capture_output=True, check=True, text=True).stdout
    streams: list[dict[str, Any]] = json.loads(out)["streams"]
    return streams


def prepare(base: str, src: str, can: dict[str, bool]) -> tuple[dict[str, Any], dict[str, Any], str]:
    """Upload, prepare, wait; returns (upload reply, final status, path of the played file)."""
    with open(src, "rb") as f:
        _, b, _ = get_url(f"{base}/api/media?name={os.path.basename(src)}", f.read(), "POST")
    up: dict[str, Any] = json.loads(b)
    mid = up["id"]
    get_url(f"{base}/api/media/{mid}/prepare", json.dumps({"can": can}).encode(), "POST")
    st: dict[str, Any] = {}
    for _ in range(300):
        time.sleep(0.2)
        st = json.loads(get_url(f"{base}/api/media/{mid}/status")[1])
        if st["state"] in ("done", "error", "cancelled"):
            break
    out = f"{src}.{mid}.mp4"
    if st.get("state") == "done":
        with open(out, "wb") as f:
            f.write(get_url(f"{base}/api/media/{mid}/play.mp4")[1])
    return up, st, out


def test_server(tmp: str) -> bool:
    if not shutil.which("ffmpeg"):
        print("SERVER: ffmpeg not on PATH - skipped")
        return True
    srt = os.path.join(tmp, "s.srt")
    with open(srt, "w", encoding="utf-8") as f:
        f.write("1\n00:00:00,500 --> 00:00:02,000\n안녕, 영화관\n\n"
                "2\n00:00:02,500 --> 00:00:03,500\nSecond line\n")
    mkv = os.path.join(tmp, "film.mkv")
    tone = "|".join(f"0.1*sin(2*PI*{220 * (k + 1)}*t)" for k in range(6))
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=4",
           "-f", "lavfi", "-i", f"aevalsrc={tone}:c=5.1:s=48000:d=4",
           "-i", srt, "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p",
           "-c:a", "ac3", "-c:s", "srt", "-metadata:s:s:0", "language=kor", mkv)
    hdr = os.path.join(tmp, "hdr.mp4")
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=2", "-f", "lavfi", "-i", "sine=440:d=2",
           "-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-x265-params",
           "log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:hdr10=1",
           "-color_primaries", "bt2020", "-color_trc", "smpte2084", "-colorspace", "bt2020nc",
           "-tag:v", "hvc1", "-c:a", "aac", hdr)

    port = free_port()
    env = {**os.environ, "PORT": str(port)}
    proc = subprocess.Popen(["node", os.path.join(ROOT, "server.js")], cwd=ROOT, env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base = f"http://127.0.0.1:{port}"
    ok = True
    try:
        caps: dict[str, Any] = {}
        for _ in range(100):
            try:
                caps = json.loads(get_url(f"{base}/api/caps")[1])
                break
            except OSError:
                time.sleep(0.1)
        print(f"server caps: ffmpeg {caps.get('ffmpeg')}, encoders {caps.get('encoders')}")

        up, st, out = prepare(base, mkv, {})
        pr = up["probe"]
        s = ffprobe(out) if st.get("state") == "done" else []
        v = [x for x in s if x["codec_type"] == "video"]
        a = [x for x in s if x["codec_type"] == "audio"]
        sub = get_url(f"{base}/api/media/{up['id']}/sub/{st['subs'][0]['k']}.vtt")[1].decode() if st.get("subs") else ""
        mkv_ok = (st.get("state") == "done" and len(v) == 1 and v[0]["codec_name"] == "h264"
                  and len(a) == 1 and a[0]["codec_name"] == "flac" and int(a[0]["channels"]) == 6
                  and sub.startswith("WEBVTT") and "안녕, 영화관" in sub and "00.500 --> " in sub)
        ok &= mkv_ok
        print(f"MKV H.264 + AC-3 5.1 + SRT: probe {pr['video']['codec']} / {[x['codec'] for x in pr['audio']]} "
              f"/ {[x['codec'] for x in pr['subs']]} -> plan {st.get('plan')}, "
              f"out {[x['codec_name'] for x in s]} {a[0]['channels'] if a else 0} ch, subtitle VTT {bool(sub)}"
              + ("  ok" if mkv_ok else f"  FAIL {st.get('message', '')}"))

        mid = up["id"]
        code, part, hd = get_url(f"{base}/api/media/{mid}/play.mp4", headers={"Range": "bytes=100-199"})
        range_ok = code == 206 and len(part) == 100 and hd.get("Content-Range", "").startswith("bytes 100-199/")
        ok &= range_ok
        print(f"range request: {code} {len(part)} bytes {hd.get('Content-Range')}" + ("  ok" if range_ok else "  FAIL"))
        get_url(f"{base}/api/media/{mid}", method="DELETE")

        _, st1, out1 = prepare(base, hdr, {"hevc": True, "hevc10": True})
        _, st2, out2 = prepare(base, hdr, {"hevc": False, "hevc10": False})
        v1 = [x for x in ffprobe(out1) if x["codec_type"] == "video"] if st1.get("state") == "done" else []
        v2 = [x for x in ffprobe(out2) if x["codec_type"] == "video"] if st2.get("state") == "done" else []
        keep_ok = bool(v1) and v1[0]["codec_name"] == "hevc" and v1[0].get("color_transfer") == "smpte2084"
        map_ok = (bool(v2) and v2[0]["codec_name"] == "h264" and v2[0].get("pix_fmt") == "yuv420p"
                  and v2[0].get("color_transfer") in ("bt709", None) and st2["plan"]["hdr"] is None)
        ok &= keep_ok and map_ok

        def desc(vs: list[dict[str, Any]]) -> str:
            return f"{vs[0]['codec_name']} {vs[0].get('pix_fmt')} {vs[0].get('color_transfer')}" if vs else "-"
        print(f"HDR10 HEVC, browser with HEVC 10-bit: {st1.get('plan', {}).get('video')} -> {desc(v1)}{mark(keep_ok)}")
        print(f"HDR10 HEVC, browser without: {st2.get('plan', {}).get('video')} -> {desc(v2)}{mark(map_ok)}")
    finally:
        proc.kill()
        proc.wait()
    return ok


# ---------------------------------------------------------------- 3. codecs
CODEC_DRIVER = r"""<script>
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUTS = [];
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (d, ...r) {
  if (d instanceof AudioDestinationNode) OUTS.push(this);
  return connect.call(this, d, ...r);
};
async function level() {
  const out = OUTS[OUTS.length - 1];
  if (!out) return 0;
  const an = new AnalyserNode(out.context, { fftSize: 8192 });
  out.connect(an);
  await sleep(250);
  const x = new Float32Array(an.fftSize);
  an.getFloatTimeDomainData(x);
  out.disconnect(an);
  return Math.sqrt(x.reduce((s, a) => s + a * a, 0) / x.length);
}
window.addEventListener('load', async () => {
  const $ = (id) => document.getElementById(id);
  const res = {};
  try {
    localStorage.clear();
    $('tab-video').click();
    const list = await (await fetch('/_t/list.json')).json();
    const withSub = await (await fetch('/_t/subs.json')).json();   // film -> subtitle file dropped with it
    const v = $('video');
    for (const name of list) {
      const b = await (await fetch('/_t/' + name)).blob();
      const dt = new DataTransfer();
      dt.items.add(new File([b], name, { type: '' }));
      if (withSub[name]) dt.items.add(new File([await (await fetch('/_t/' + withSub[name])).blob()], withSub[name]));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt }));
      await sleep(300);
      const t0 = performance.now();
      let r = {};
      while (performance.now() - t0 < 90000) {
        await sleep(250);
        const q = v.getVideoPlaybackQuality();
        r = { t: +v.currentTime.toFixed(2), frames: q.totalVideoFrames, audio: v.webkitAudioDecodedByteCount,
          paused: v.paused, w: v.videoWidth,
          // direct: the file itself; stream: FFmpeg's copy played while written; ffmpeg: its finished file
          src: !$('v-badges').textContent.includes('FFmpeg') ? 'direct'
            : v.src.startsWith('blob:') ? 'stream' : 'ffmpeg',
          msg: $('v-msg').hidden ? '' : $('v-msg-text').textContent, subs: $('v-sub').options.length };
        if (!r.paused && r.t > 2.5 && r.frames > 10 && r.audio > 0) break;
      }
      r.rms = await level();
      r.badges = $('v-badges').textContent;
      if (withSub[name]) {
        await sleep(300);
        r.ext = [...v.textTracks].map((x) => `${x.label}:${x.mode}:${x.cues ? x.cues.length : 0}`).join(' ');
      }
      res[name] = r;
      v.pause();
      await sleep(200);
    }
  } catch (e) { res.error = String(e); }
  await fetch('/_t/done', { method: 'POST', body: JSON.stringify(res) });
});
</script>"""

LAVFI_V = ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=6"]
TONE = "|".join(f"0.1*sin(2*PI*{220 * (k + 1)}*t)" for k in range(8))


def tone(ch: int, layout: str) -> list[str]:
    expr = "|".join(TONE.split("|")[:ch])
    return ["-f", "lavfi", "-i", f"aevalsrc={expr}:c={layout}:s=48000:d=6"]


# name -> (ffmpeg arguments after the inputs, inputs); each a film the browser
# meets in practice
CODECS: dict[str, tuple[list[str], list[str]]] = {
    "h264_aac.mp4": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"], tone(2, "stereo")),
    "h264-10bit_flac.mkv": (["-c:v", "libx264", "-pix_fmt", "yuv420p10le", "-c:a", "flac"], tone(2, "stereo")),
    "h264-444_aac.mkv": (["-c:v", "libx264", "-pix_fmt", "yuv444p", "-c:a", "aac"], tone(2, "stereo")),
    "hevc_eac3-51.mkv": (["-c:v", "libx265", "-x265-params", "log-level=error", "-pix_fmt", "yuv420p",
                          "-c:a", "eac3"], tone(6, "5.1")),
    "h264_ac3-51.mkv": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "ac3"], tone(6, "5.1")),
    "h264_dts-51.mkv": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "dca", "-strict", "-2"], tone(6, "5.1")),
    # (FFmpeg's TrueHD encoder stops at 5.1; real Blu-ray TrueHD 7.1 decodes as 8 channels)
    "h264_truehd-51.mkv": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "truehd", "-strict", "-2"],
                           tone(6, "5.1")),
    "h264_pcm24.mkv": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s24le"], tone(2, "stereo")),
    "vp9_opus.webm": (["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus"],
                      tone(2, "stereo")),
    "av1_opus-51.mkv": (["-c:v", "libsvtav1", "-preset", "12", "-svtav1-params", "log-level=0",
                         "-c:a", "libopus"], tone(6, "5.1")),
    "theora_vorbis.ogv": (["-c:v", "libtheora", "-c:a", "libvorbis"], tone(2, "stereo")),
    "mpeg2_mp2.mpg": (["-c:v", "mpeg2video", "-c:a", "mp2"], tone(2, "stereo")),
    "mpeg2_ac3.vob": (["-f", "vob", "-c:v", "mpeg2video", "-c:a", "ac3"], tone(6, "5.1")),
    "xvid_mp3.avi": (["-c:v", "mpeg4", "-vtag", "XVID", "-c:a", "libmp3lame"], tone(2, "stereo")),
    "wmv2_wma.wmv": (["-c:v", "wmv2", "-c:a", "wmav2"], tone(2, "stereo")),
    "flv_mp3.flv": (["-c:v", "flv1", "-c:a", "libmp3lame", "-ar", "44100"], tone(2, "stereo")),
    "mpeg2ts_h264_ac3.ts": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "ac3"], tone(6, "5.1")),
    "prores_pcm.mov": (["-c:v", "prores_ks", "-profile:v", "1", "-c:a", "pcm_s16le"], tone(2, "stereo")),
    "h264_alac.m4a.mov": (["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "alac"], tone(2, "stereo")),
}


def test_codecs(tmp: str) -> bool:
    if not shutil.which("ffmpeg"):
        print("CODECS: ffmpeg not on PATH - skipped")
        return True
    files: dict[str, bytes] = {}
    for name, (args, audio) in CODECS.items():
        out = os.path.join(tmp, name)
        try:
            ffmpeg(*LAVFI_V, *audio, "-map", "0:v", "-map", "1:a", "-shortest", *args, out)
        except subprocess.CalledProcessError:
            print(f"  {name:24s} (this FFmpeg cannot make it - skipped)")
            continue
        files[name] = read(out)
    order = list(files)       # (bitmap subtitles: FFmpeg cannot make them from text, so none here)
    files["list.json"] = json.dumps(order).encode()
    # a subtitle file dropped with a film the server must convert: it has to survive the conversion
    with_sub = {"h264_ac3-51.mkv": "h264_ac3-51.ko.srt"} if "h264_ac3-51.mkv" in files else {}
    files["h264_ac3-51.ko.srt"] = "1\n00:00:00,000 --> 00:00:06,000\n변환 뒤에도 자막\n".encode()
    files["subs.json"] = json.dumps(with_sub).encode()

    port = free_port()
    proc = subprocess.Popen(["node", os.path.join(ROOT, "server.js")], cwd=ROOT, env={**os.environ, "PORT": str(port)},
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                get_url(f"http://127.0.0.1:{port}/api/caps")
                break
            except OSError:
                time.sleep(0.1)
        _, body = serve(files, "", CODEC_DRIVER, api=f"http://127.0.0.1:{port}", wait=900)
    finally:
        proc.kill()
        proc.wait()
    try:
        res: dict[str, Any] = json.loads(body)
    except json.JSONDecodeError:
        print(f"CODECS: browser run failed: {body}")
        return False
    ok = "error" not in res
    for name in order:
        r = res.get(name, {})
        good = (not r.get("paused", True) and float(r.get("t", 0)) > 2 and int(r.get("frames", 0)) > 10
                and int(r.get("audio", 0)) > 0 and float(r.get("rms", 0)) > 1e-3)
        if name in with_sub:      # the dropped subtitle, still there and showing after FFmpeg
            good = good and r.get("src") in ("stream", "ffmpeg") and "한국어:showing:1" in str(r.get("ext", ""))
        ok &= good
        print(f"  {name:24s} {r.get('src', '-'):6s} frames {r.get('frames', 0):4d}  audio {r.get('audio', 0):8d} B"
              f"  out {float(r.get('rms', 0)):.3f}{mark(good)}  {r.get('badges', '')} {r.get('msg', '')}"
              + (f"  subtitles [{r['ext']}]" if "ext" in r else ""))
    if "error" in res:
        print(f"  error: {res['error']}")
    return ok


# ---------------------------------------------------------------- 4. ui
def test_ui(tmp: str) -> bool:
    f = os.path.join(tmp, "ui.mp4")
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=6", "-f", "lavfi", "-i", "sine=440:d=6",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-movflags", "+faststart", f)
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=60", "-f", "lavfi", "-i", "sine=440:d=60",
           "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2",
           "-movflags", "+faststart", f + ".bad.mp4")
    bad = bytearray(read(f + ".bad.mp4"))
    a = int(len(bad) * 0.25)                         # ~15 s, keyframes every ~10 s
    n = len(bad) // 80
    bad[a:a + n] = np.random.default_rng(4).integers(0, 256, n, dtype=np.uint8).tobytes()
    smi = ("<SAMI><HEAD><STYLE><!-- .KRCC { Name: Korean; lang: ko-KR; } --></STYLE></HEAD><BODY>\n"
           "<SYNC Start=0><P Class=KRCC>안녕하세요\n<SYNC Start=5500><P Class=KRCC>&nbsp;\n</BODY></SAMI>\n")
    ass = ("[Script Info]\nScriptType: v4.00+\n\n[Events]\n"
           "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
           "Dialogue: 0,0:00:00.00,0:00:05.50,Default,,0,0,0,,{\\i1}Second, episode{\\i0}\n")
    files = {"ui.mp4": read(f), "bad.mp4": bytes(bad),
             "ep1.smi": smi.encode("cp949"), "ep2.ass": ass.encode("utf-8-sig")}
    _, body = serve(files, "", UI_DRIVER)
    try:
        r: dict[str, Any] = json.loads(body)
    except json.JSONDecodeError:
        print(f"UI: browser run failed: {body}")
        return False
    checks = {
        "starts in music": r.get("startMode") == "music",
        "video tab shows the player": r.get("mode") == "video" and r.get("videoShown") and r.get("musicHidden"),
        "video shortcuts shown": r.get("footVideo"),
        "dropped film plays": r.get("playing") and r.get("title") == "Test Film",
        "badges": "320×180" in r.get("badges", []) and any("업믹스" in b for b in r.get("badges", [])),
        "sound comes out": float(r.get("rms", 0)) > 1e-3,
        "key D: dialogue": r.get("dialog") == "on",
        "gets past a damaged stretch": r.get("pastDamage") and int(r.get("damageErrors", 0)) > 0,
        "folder: playlist in order": r.get("list") == ["Show S01E01*", "Show S01E02"] and r.get("nextShown"),
        "folder: CP949 SAMI shows": (r.get("ep1") or {}).get("text") == "안녕하세요"
        and (r.get("ep1") or {}).get("label") == "한국어",
        "folder: next episode + ASS": (r.get("ep2") or {}).get("text") == "Second, episode"
        and (r.get("ep2") or {}).get("label") == "English" and r.get("listAfter") == 1,
        "music tab pauses the film": r.get("pausedOnLeave") and r.get("backToMusic"),
        "tab remembered": r.get("savedTab") == "music",
    }
    for k, v in checks.items():
        print(f"  {k:28s} {'ok' if v else 'FAIL'}")
    err = f", error {r['error']}" if "error" in r else ""
    print(f"  folder {r.get('list')} ep1 {r.get('ep1')} ep2 {r.get('ep2')} {r.get('ep2dbg')}")
    print(f"  badges {r.get('badges')}, rms {float(r.get('rms', 0)):.4f}, "
          f"decode errors recovered {r.get('damageErrors')}{err}")
    return all(bool(v) for v in checks.values())


# ---------------------------------------------------------------- 5. stream
STREAM_DRIVER = r"""<script>
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
window.addEventListener('load', async () => {
  const $ = (id) => document.getElementById(id);
  const r = {};
  const until = async (f, ms) => {
    const s = performance.now();
    while (!f() && performance.now() - s < ms) await sleep(25);
    return f();
  };
  // the test's own files, fetched again if a connection drops (Windows loopback, under load)
  const blobOf = async (u) => {
    for (let i = 0; ; i++) {
      try { return await (await fetch(u)).blob(); } catch (e) { if (i >= 3) throw e; await sleep(500); }
    }
  };
  const mark = (what) => {     // progress, so that a timeout says where it stopped
    r.step = what;
    fetch('/_t/step', { method: 'POST', body: JSON.stringify(r) }).catch(() => {});
  };
  try {
    localStorage.clear();
    $('tab-video').click();
    await sleep(100);
    const v = $('video');
    const T = performance.now();
    r.ev = [];
    const tm = () => ((performance.now() - T) / 1000).toFixed(2);
    const note = (s) => r.ev.length < 120 && r.ev.push(`${tm()} ${s}`);
    for (const e of ['loadstart', 'loadedmetadata', 'error', 'canplay', 'playing', 'waiting']) {
      v.addEventListener(e, () => note(`${e} ${v.src.slice(0, 4)}`));
    }
    // when the page asks for a run and joins it (a stall says which never came back)
    const fetch0 = window.fetch;
    window.fetch = (u, o) => {
      const s = String(u);
      const p = fetch0(u, o);
      if (/\/(live|prepare)/.test(s)) {
        const w = s.split('/').pop();
        note(`ask ${w}`);
        p.then((x) => note(`got ${x.status} ${w}`), (e) => note(`fail ${e.name} ${w}`));
      }
      return p;
    };
    const dt = new DataTransfer();
    dt.items.add(new File([await blobOf('/_t/long.mkv')], 'Long Film.mkv'));
    dt.items.add(new File([await blobOf('/_t/long.srt')], 'Long Film.ko.srt'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt }));
    mark('dropped');
    // AC-3 sound: the browser plays the picture silently, the player hands the film to FFmpeg
    await until(() => !$('v-msg').hidden && /변환|FFmpeg/.test($('v-msg-text').textContent), 30000);
    const t0 = performance.now();
    const streaming = () => v.src.startsWith('blob:') && $('v-badges').textContent.includes('FFmpeg');
    await until(() => streaming() && !v.paused && v.readyState >= 3 && v.webkitAudioDecodedByteCount > 0, 120000);
    mark('first play');
    r.firstPlay = (performance.now() - t0) / 1000;
    r.fromDrop = (performance.now() - T) / 1000;
    r.ev.push('first-play');
    const b = v.buffered;
    const span = b.length ? `${b.start(0).toFixed(1)}-${b.end(b.length - 1).toFixed(1)}` : '-';
    r.diag = `src ${v.src.slice(0, 5)} paused ${v.paused} rs ${v.readyState} t ${v.currentTime.toFixed(2)} `
      + `a ${v.webkitAudioDecodedByteCount} buf ${span} badges ${$('v-badges').textContent} `
      + `msg ${$('v-msg').hidden ? '' : $('v-msg-text').textContent} err ${v.error && v.error.message}`;
    r.convShown = await until(() => !$('v-conv').hidden, 2000);   // drawn at the next status
    // subtitle sync: ] five times = +0.5 s, then [ once = +0.4 s
    const tr = await (async () => {
      await until(() => [...v.textTracks].some((x) => x.mode === 'showing' && x.cues && x.cues.length), 5000);
      return [...v.textTracks].find((x) => x.mode === 'showing'); })();
    const c0 = tr ? tr.cues[1].startTime : -1;
    const key = (code, o = {}) => document.body.dispatchEvent(
      new KeyboardEvent('keydown', { code, bubbles: true, ...o }));
    r.chapTicks = $('v-chap').children.length;
    for (let i = 0; i < 5; i++) key('BracketRight');
    key('BracketLeft');
    r.cueShift = tr ? +(tr.cues[1].startTime - c0).toFixed(3) : null;
    r.syncShown = $('v-sync-v').value;
    r.osd = $('v-osd').textContent;
    key('Backslash');
    r.cueBack = tr ? +(tr.cues[1].startTime - c0).toFixed(3) : null;
    // far ahead of the conversion: a run from there, not a wait for FFmpeg to get there
    const seekAndPlay = async (to, how = () => { v.currentTime = to; }) => {
      const s = performance.now();
      const f0 = v.getVideoPlaybackQuality().totalVideoFrames;
      const a0 = v.webkitAudioDecodedByteCount;
      how();
      const ok = await until(() => v.currentTime >= to + 1 && !v.paused
        && v.getVideoPlaybackQuality().totalVideoFrames > f0 + 10 && v.webkitAudioDecodedByteCount > a0, 60000);
      const res = { ok, s: +((performance.now() - s) / 1000).toFixed(2), at: +v.currentTime.toFixed(1) };
      if (!ok) {
        const b = v.buffered;
        res.state = `rs ${v.readyState} seeking ${v.seeking} paused ${v.paused} buffered `
          + [...Array(b.length).keys()].map((i) => `${b.start(i).toFixed(2)}-${b.end(i).toFixed(2)}`).join(',')
          + ` msg ${$('v-msg').hidden ? '' : $('v-msg-text').textContent}`;
      }
      return res;
    };
    mark('seeks');
    r.far = await seekAndPlay(540, () => key('Digit9'));     // 9: 90 % of the film
    r.back = await seekAndPlay(30);
    r.near = await seekAndPlay(40);
    mark('features');
    // features from desktop players
    key('ArrowRight', { ctrlKey: true });                     // next chapter: 1:00
    await until(() => v.currentTime >= 60 && v.currentTime < 62, 5000);
    r.chapter = +v.currentTime.toFixed(1);
    r.chapterOsd = $('v-osd').textContent;
    key('Period', { shiftKey: true });
    key('Period', { shiftKey: true });
    r.rate = v.playbackRate;
    r.rateUi = $('v-rate').value;
    key('Backspace');
    r.rateBack = v.playbackRate;
    key('ArrowDown');
    r.vol = $('v-vol').value;
    r.volOsd = $('v-osd').textContent;
    key('ArrowUp');
    key('Period');                                            // one frame on (pauses)
    await until(() => v.paused, 3000);
    await sleep(300);
    const fa = v.currentTime;
    key('Period');
    await sleep(300);
    r.frame = +(v.currentTime - fa).toFixed(4);
    r.paused = v.paused;
    key('KeyS', { shiftKey: true });
    await until(() => /스크린샷/.test($('v-osd').textContent), 3000);
    r.shot = $('v-osd').textContent;
    $('v-subsize').querySelector('[data-v="1.25"]').click();
    r.subsize = localStorage.getItem('spatial.v.subsize');
    // the keys work from wherever the focus is: a button just clicked, a list just picked
    const onEl = (el, code, o = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true, ...o }));
    $('v-play').focus();
    const ta = v.currentTime;
    onEl($('v-play'), 'ArrowRight');
    r.arrowFromButton = +(v.currentTime - ta).toFixed(1);
    onEl($('v-play'), 'ArrowLeft');
    // the subtitle panel on the bar: position up twice, size up once; Shift+up from a list
    $('v-subbtn').click();
    r.panelOpen = !$('v-subpanel').hidden;
    const act = (a, d) => $('v-subpanel').querySelector(`[data-act="${a}"]${d ? `[data-d="${d}"]` : ''}`).click();
    act('pos', '2');
    act('pos', '2');
    act('size', '0.1');
    act('sync', '0.1');
    r.spSize = $('v-sp-size').value;
    r.spSync = $('v-sp-sync').value;
    act('sync0');
    $('v-rate').focus();
    onEl($('v-rate'), 'ArrowUp', { shiftKey: true });
    r.subpos = localStorage.getItem('spatial.v.subpos');
    r.subUp = $('screen').style.getPropertyValue('--sub-up');
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    r.panelClosed = $('v-subpanel').hidden;
    mark('drop again');
    // left at ~1:00: opened again, it goes on from there
    r.saved = JSON.parse(localStorage.getItem('spatial.v.resume') || '{}');
    const dt2 = new DataTransfer();
    dt2.items.add(new File([await blobOf('/_t/long.mkv')], 'Long Film.mkv'));
    const t2 = performance.now();
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt2 }));
    await sleep(200);
    r.resumed = await until(() => !v.paused && v.currentTime > 60 && v.webkitAudioDecodedByteCount > 0, 30000);
    r.resumeAt = +v.currentTime.toFixed(1);
    r.resumeS = +((performance.now() - t2) / 1000).toFixed(2);
    await until(() => /이어서/.test($('v-osd').textContent), 3000);
    r.resumeOsd = $('v-osd').textContent;
    mark('to the end');
    // the end: FFmpeg finishes, the stream ends, the film ends
    v.currentTime = 592;
    r.ended = await until(() => v.ended, 90000);
    if (!r.ended) {
      const b = v.buffered;
      r.endState = `t ${v.currentTime.toFixed(2)} rs ${v.readyState} buffered `
        + [...Array(b.length).keys()].map((i) => `${b.start(i).toFixed(2)}-${b.end(i).toFixed(2)}`).join(',');
    }
    r.duration = v.duration;
    r.msg = $('v-msg').hidden ? '' : $('v-msg-text').textContent;
  } catch (e) { r.error = String(e); }
  await fetch('/_t/done', { method: 'POST', body: JSON.stringify(r) });
});
</script>"""


def test_stream(tmp: str) -> bool:
    if not shutil.which("ffmpeg"):
        print("STREAM: ffmpeg not on PATH - skipped")
        return True
    film = os.path.join(tmp, "long.mkv")
    # 10 minutes of MPEG-2 (re-encoded by FFmpeg) with AC-3 5.1 (converted to FLAC), a chapter a minute
    meta = os.path.join(tmp, "chapters.txt")
    with open(meta, "w", encoding="utf-8") as f:
        f.write(";FFMETADATA1\n" + "".join(
            f"[CHAPTER]\nTIMEBASE=1/1\nSTART={t}\nEND={t + 60}\ntitle=Chapter {t // 60 + 1}\n"
            for t in range(0, 600, 60)))
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=600", *tone(6, "5.1")[:-1],
           tone(6, "5.1")[-1].replace("d=6", "d=600"), "-i", meta, "-map", "0:v", "-map", "1:a", "-map_chapters", "2",
           "-c:v", "mpeg2video", "-q:v", "5", "-c:a", "ac3", film)
    srt = "".join(f"{i + 1}\n00:{i // 60:02d}:{i % 60:02d},000 --> 00:{i // 60:02d}:{i % 60:02d},800\n자막 {i}\n\n"
                  for i in range(0, 600, 2))
    port = free_port()
    log = open(os.path.join(tmp, "stream-server.log"), "w", encoding="utf-8")  # noqa: SIM115 - closed with the server
    proc = subprocess.Popen(["node", os.path.join(ROOT, "server.js")], cwd=ROOT, env={**os.environ, "PORT": str(port)},
                            stdout=subprocess.DEVNULL, stderr=log)
    base = f"http://127.0.0.1:{port}"
    st: dict[str, Any] = {}
    try:
        for _ in range(100):
            try:
                get_url(f"{base}/api/caps")
                break
            except OSError:
                time.sleep(0.1)
        _, body = serve({"long.mkv": read(film), "long.srt": srt.encode()}, "", STREAM_DRIVER, api=base, wait=600)
        # the same film converted whole, the way it was before streaming: how long that took
        t0 = time.time()
        _, st, _ = prepare(base, film, {})
        whole = time.time() - t0
    except OSError as e:
        whole = 0.0
        print(f"STREAM: the server stopped ({e}); its last words:")
    finally:
        proc.kill()
        proc.wait()
        log.close()
        if os.environ.get("SPATIAL_TRACE"):      # traced: keep the whole log (the temp folder goes)
            shutil.copy(os.path.join(tmp, "stream-server.log"),
                        os.path.join(tempfile.gettempdir(), "spatial-stream-server.log"))
        if proc.returncode not in (None, 1) or whole == 0.0:
            with open(os.path.join(tmp, "stream-server.log"), encoding="utf-8", errors="replace") as f:
                print("".join(f.readlines()[-25:]))
    try:
        r: dict[str, Any] = json.loads(body)
    except json.JSONDecodeError:
        print(f"STREAM: browser run failed: {body}")
        print("  proxy: " + "\n  proxy: ".join(PROXY_ERRORS[-10:]))
        with open(os.path.join(tmp, "stream-server.log"), encoding="utf-8", errors="replace") as f:
            print("  server: " + "  server: ".join(f.readlines()[-60:]))
        return False
    far, back, near = (r.get(k) or {} for k in ("far", "back", "near"))
    checks = {
        "plays while converting": float(r.get("firstPlay", 99)) < 10 and r.get("convShown"),
        "starts sooner than a whole copy": float(r.get("firstPlay", 99)) < whole / 2,
        "far seek: a run from there": far.get("ok") and float(far.get("s", 99)) < 10,
        "seek back before that run": back.get("ok") and float(back.get("s", 99)) < 10,
        "seek within the stream": near.get("ok") and float(near.get("s", 99)) < 5,
        "the film ends (playlist goes on)": r.get("ended") is True,
        "subtitle sync +0.4 s": r.get("cueShift") == 0.4 and r.get("syncShown") == "+0.4"
        and "+0.4" in r.get("osd", ""),
        "subtitle sync reset": r.get("cueBack") == 0.0,
        "chapters: marks, Ctrl+->": r.get("chapTicks") == 9 and 60 <= float(r.get("chapter", 0)) < 62
        and "챕터 2" in r.get("chapterOsd", ""),
        "speed: > > then Backspace": r.get("rate") == 1.5 and r.get("rateUi") == "1.5" and r.get("rateBack") == 1,
        "volume: down arrow": r.get("vol") == "95" and "95%" in r.get("volOsd", ""),
        "frame step: . (pauses)": r.get("paused") is True and 0.03 < float(r.get("frame", 0)) < 0.06,
        "screenshot: Shift+S": "1280×720" in r.get("shot", ""),
        "subtitle size remembered": r.get("subsize") == "1.25",
        "arrow keys from a button": r.get("arrowFromButton") == 5,
        "subtitle panel: size, sync, position": bool(r.get("panelOpen")) and r.get("spSize") == "135%"
        and r.get("spSync") == "+0.1초" and r.get("subpos") == "6" and r.get("subUp") == "6%"
        and bool(r.get("panelClosed")),
        "takes the film up again": r.get("resumed") is True and float(r.get("resumeAt", 0)) >= 60
        and "이어서" in r.get("resumeOsd", "") and any(60 <= e.get("t", 0) <= 62 for e in r.get("saved", {}).values()),
    }
    for k, v in checks.items():
        print(f"  {k:34s} {'ok' if v else 'FAIL'}")
    print(f"  first picture and sound {float(r.get('firstPlay', 0)):.2f} s after the hand-over to FFmpeg; "
          f"the whole conversion takes {whole:.1f} s ({st.get('plan', {}).get('video')})")
    print(f"  chapter {r.get('chapter')} '{r.get('chapterOsd')}' ({r.get('chapTicks')} marks), rate {r.get('rate')} -> "
          f"{r.get('rateBack')}, volume {r.get('vol')}, frame +{r.get('frame')} s, '{r.get('shot')}'")
    print(f"  arrow from a button +{r.get('arrowFromButton')} s; subtitle panel {r.get('spSize')}, "
          f"{r.get('spSync')}, position {r.get('subpos')} ({r.get('subUp')}), closed {r.get('panelClosed')}")
    print(f"  taken up again at {r.get('resumeAt')} s, playing {r.get('resumeS')} s after the drop: "
          f"'{r.get('resumeOsd')}'")
    print(f"  far seek {far}, back {back}, near {near}, duration {r.get('duration')}"
          + (f", message '{r['msg']}'" if r.get("msg") else "") + (f", error {r['error']}" if "error" in r else ""))
    print(f"  at first play: {r.get('diag')}")
    if r.get("endState"):
        print(f"  at the end: {r.get('endState')}")
    print(f"  from the drop to picture and sound: {float(r.get('fromDrop', 0)):.2f} s; events {r.get('ev')}")
    if not all(bool(v) for v in checks.values()):
        print(f"  events {r.get('ev')}")
        print("  proxy: " + "\n  proxy: ".join(PROXY_ERRORS[-10:]))
        with open(os.path.join(tmp, "stream-server.log"), encoding="utf-8", errors="replace") as f:
            print("  server: " + "  server: ".join(f.readlines()[-60:]))
    return all(bool(v) for v in checks.values())


QUOTA_PAGE = r"""<!DOCTYPE html><html><body><video id="v" muted autoplay></video><script type="module">
import { LiveStream } from '/js/stream.js';
// the server's /live and /status, played by a file: one run, written whole
const fetch0 = window.fetch;
window.fetch = (u, o) => fetch0(/\/live\?/.test(String(u)) ? '/_t/live.mp4'
  : /\/status$/.test(String(u)) ? '/_t/status.json' : u, o);
const v = document.getElementById('v');
const ls = new LiveStream(v, { id: 'x', mime: 'video/mp4; codecs="avc1.64001e,flac"', duration: 240,
  run: { n: 1, start: 0, offset: 0, done: true }, onFar: () => {} });
v.src = ls.url;
v.playbackRate = 4;
const t0 = performance.now();
while (v.currentTime < 120 && performance.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 100));
await fetch0('/_t/done', { method: 'POST', body: JSON.stringify({
  t: +v.currentTime.toFixed(1), ahead: ls.ahead, s: +((performance.now() - t0) / 1000).toFixed(1) }) });
</script></body></html>"""


def test_quota(tmp: str) -> bool:
    """5.1 FLAC fills Chrome's sound buffer (some 12 MB) after 20-30 s: the stream must read
    less far ahead and go on, not stop where the buffer ends (it did: a seek was needed)."""
    film = os.path.join(tmp, "quota.mp4")
    ffmpeg("-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=240", "-f", "lavfi",
           "-i", "anoisesrc=d=240:c=pink:r=48000:a=0.3", "-filter_complex",
           "[1:a]pan=5.1|c0=c0|c1=0.9*c0|c2=0.8*c0|c3=0.1*c0|c4=0.7*c0|c5=0.6*c0[a]",
           "-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "1M",
           "-c:a", "flac", "-compression_level", "0", "-sample_fmt", "s32",
           "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-min_frag_duration", "1000000", film)
    status = json.dumps({"state": "done", "run": {"n": 1, "done": True}}).encode()
    _, body = serve({"live.mp4": read(film), "status.json": status}, QUOTA_PAGE, None, wait=90)
    try:
        r: dict[str, Any] = json.loads(body)
    except json.JSONDecodeError:
        print(f"QUOTA: browser run failed: {body}")
        return False
    ok = float(r.get("t", 0)) >= 120 and float(r.get("ahead", 90)) < 90
    print(f"  plays past a full buffer         {'ok' if ok else 'FAIL'}")
    print(f"  at {r.get('t')} s after {r.get('s')} s (4x); reads {r.get('ahead')} s ahead now (was 90)")
    return ok


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    only = set(sys.argv[1:])                 # e.g. "codecs": run only these parts
    tmp = tempfile.mkdtemp(prefix="spatial-cinema-media-")

    def part(name: str) -> bool:
        return not only or name in only
    e = s = c = u = m = q = True
    try:
        if part("engine"):
            print("== engine")
            e = test_engine(tmp)
        if part("server"):
            print("== server")
            s = test_server(tmp)
        if part("codecs"):
            print("== codecs (real app page, FFmpeg server)")
            c = test_codecs(tmp)
        if part("ui"):
            print("== ui")
            u = test_ui(tmp)
        if part("stream"):
            print("== stream (play while FFmpeg converts)")
            m = test_stream(tmp)
        if part("quota"):
            print("== quota (5.1 FLAC fills the browser's buffer)")
            q = test_quota(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    ok = e and s and c and u and m and q
    print(f"\nCINEMA TEST: {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
