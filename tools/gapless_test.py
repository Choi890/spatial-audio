"""
Track changes and remembered settings, through the real app page in headless Chrome.

Three short tracks are dropped onto the page, as a user would, and recorded
at the output of the engine:

  continuous  one band-limited piece (all content < 4 kHz) cut in three, as
              on a live album: the tracks must run into each other without a
              hole and without a click (energy above 12 kHz)
  silence     tracks that end in 0.3 s of silence and start at once: the
              next track must start right after the silence, first note
              intact (not faded in), without a click
  media       the OS media controls (headphone buttons, the Windows media
              overlay): a scrub (three quick seekto), seekbackward and
              seekforward must land where asked, the scrub as one jump,
              without a click, and the OS must be told the position
  persist     amount and Spatial / original are changed, the page reloaded:
              both must come back

    python tools/gapless_test.py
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
from urllib.parse import unquote

import numpy as np
from numpy.typing import NDArray
from scipy.io import wavfile
from scipy.signal import butter, sosfilt, sosfiltfilt

Arr = NDArray[Any]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
FS = 48000
CHROME = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]
NAMES = ["01 Test - Alpha.wav", "02 Test - Beta.wav", "03 Test - Gamma.wav"]

# runs in the page before the app: finds the engine output, records it, drops the files
DRIVER = r"""<script>
const QS = new URLSearchParams(location.search), MODE = QS.get('mode');
const FILES = NAMES.slice(0, Number(QS.get('n') || NAMES.length));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// what the app hands the OS media controls
const H = {}, POS = [];
if (navigator.mediaSession) {
  const ms = navigator.mediaSession, sah = ms.setActionHandler.bind(ms), sps = ms.setPositionState.bind(ms);
  ms.setActionHandler = (a, f) => { H[a] = f; return sah(a, f); };
  ms.setPositionState = (st) => { POS.push(st ? { ...st } : null); return sps(st); };
}
const post = (p, b) => fetch(p, { method: 'POST', body: b });
const connect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function (d, ...r) {
  if (d instanceof AudioDestinationNode && !window.__out) window.__out = this;
  return connect.call(this, d, ...r);
};
window.addEventListener('load', async () => {
  const $ = (id) => document.getElementById(id);
  try {
    if (MODE === 'persist') {
      if (!sessionStorage.getItem('reloaded')) {
        localStorage.clear();
        const a = $('amount');
        a.value = '60';
        a.dispatchEvent(new Event('input'));
        a.dispatchEvent(new Event('change'));
        $('m-original').click();
        sessionStorage.setItem('reloaded', '1');
        location.reload();
        return;
      }
      await post('/_t/done', JSON.stringify({ amount: $('amount').value, shown: $('amount-v').textContent,
        original: $('m-original').classList.contains('on') }));
      return;
    }
    localStorage.clear();
    while (!window.__out) await new Promise((r) => setTimeout(r, 20));
    const ctx = window.__out.context;
    const src = `registerProcessor('rec', class extends AudioWorkletProcessor {
      process(ins) {
        const i = ins[0];
        if (i.length === 2) this.port.postMessage([i[0].slice(), i[1].slice()]);
        return true;
      } });`;
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    const rec = new AudioWorkletNode(ctx, 'rec',
      { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 2, channelCountMode: 'explicit' });
    const chunks = [[], []];
    rec.port.onmessage = (e) => { chunks[0].push(e.data[0]); chunks[1].push(e.data[1]); };
    window.__out.connect(rec);
    if (MODE.endsWith('original')) $('m-original').click();
    const dt = new DataTransfer();
    for (const [k, n] of FILES.entries()) {
      const b = await (await fetch(`/_t/${k}.wav`)).blob();
      dt.items.add(new File([b], n, { type: 'audio/wav' }));
    }
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt }));
    const players = [$('audio'), $('audio2')];
    const last = FILES[FILES.length - 1].replace(/^.* - (.*)\.wav$/, '$1');
    const media = {};
    if (MODE.startsWith('media')) {
      const a = players[0];
      while (a.currentTime < 0.8) await sleep(10);
      let seeks = 0;
      a.addEventListener('seeking', () => seeks++);
      for (const t of [3, 3.5, 4]) { H.seekto({ action: 'seekto', seekTime: t }); await sleep(15); }
      await sleep(600);
      media.scrubSeeks = seeks;
      media.afterScrub = a.currentTime;
      H.seekbackward({ action: 'seekbackward', seekOffset: 2 });
      await sleep(600);
      media.afterBack = a.currentTime;
      H.seekforward({ action: 'seekforward' });            // default 10 s: runs to the end
    }
    const titles = [];
    const t0 = performance.now();
    while (performance.now() - t0 < 30000) {
      const t = document.title.split(' · ')[0];
      if (titles[titles.length - 1] !== t) titles.push(t);
      if (t === last && performance.now() - t0 > 2000 && players.every((p) => p.paused)) break;
      await sleep(20);
    }
    media.positions = POS;
    media.handlers = Object.keys(H).sort();
    await new Promise((r) => setTimeout(r, 400));
    const n = chunks[0].reduce((s, a) => s + a.length, 0);
    const out = new Float32Array(2 * n);
    let o = 0;
    for (const a of chunks[0]) { out.set(a, o); o += a.length; }
    for (const a of chunks[1]) { out.set(a, o); o += a.length; }
    const extra = encodeURIComponent(JSON.stringify(media));
    await post(`/_t/result?n=${n}&titles=${encodeURIComponent(titles.join(','))}&media=${extra}`, out.buffer);
    await post('/_t/done', 'ok');
  } catch (e) { await post('/_t/done', 'ERR ' + e); }
});
</script>""".replace("NAMES", json.dumps(NAMES))


@dataclass
class Run:
    """What one page load posts back."""
    capture: Arr = field(default_factory=lambda: np.zeros((2, 0)))
    titles: list[str] = field(default_factory=lambda: list[str]())
    media: dict[str, Any] = field(default_factory=lambda: dict[str, Any]())
    status: str = "timeout"


def tones(n: int) -> Arr:
    t = np.arange(n) / FS
    x = np.zeros((2, n))
    for k, f0 in enumerate([110, 220, 330, 440, 660, 880]):
        x[k % 2] += np.sin(2 * np.pi * f0 * t + k) * 0.1
        x[(k + 1) % 2] += np.sin(2 * np.pi * f0 * t + 2 * k) * 0.05
    x = sosfiltfilt(butter(8, 3500, fs=FS, output="sos"), x, axis=1)   # nothing above ~4 kHz
    return np.asarray(x / np.max(np.abs(x)) * 0.7)


def edges(n: int, rise: float, fall: float) -> Arr:
    """Linear fade in / out envelope, so the test files have no clicks of their own."""
    a, b = int(rise * FS), int(fall * FS)
    env = np.ones(n)
    env[:a] = np.linspace(0, 1, a)
    env[n - b:] = np.linspace(1, 0, b)
    return env


def tracks(mode: str) -> list[Arr]:
    if mode == "media":
        return [tones(8 * FS) * edges(8 * FS, 0.05, 0.05)]            # one 8 s track
    if mode == "silence":
        seg, pad = 2 * FS, int(0.3 * FS)
        out: list[Arr] = []
        for i in range(3):
            x = tones(seg) * edges(seg, 0.005, 0.05)                    # starts at once (5 ms rise)
            out.append(np.concatenate([x, np.zeros((2, pad))], axis=1) if i < 2 else x)
        return out
    s = tones(6 * FS) * edges(6 * FS, 0.05, 0.05)                       # one piece, cut in three
    return [s[:, :2 * FS], s[:, 2 * FS:4 * FS], s[:, 4 * FS:]]


def wav_bytes(x: Arr) -> bytes:
    buf = io.BytesIO()
    wavfile.write(buf, FS, x.astype(np.float32).T)
    return buf.getvalue()


def run_page(exe: str, mode: str, files: list[bytes]) -> Run:
    run, done = Run(), threading.Event()

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a: Any, **k: Any) -> None:
            self.extensions_map = {**self.extensions_map,
                                   ".js": "text/javascript", ".json": "application/json", ".wav": "audio/wav"}
            super().__init__(*a, directory=WEB, **k)           # handles the request

        def log_message(self, format: str, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            if self.path.startswith("/_t/"):
                return self._send(files[int(self.path[4])], "audio/wav")
            if self.path.startswith("/index.html"):
                with open(os.path.join(WEB, "index.html"), encoding="utf-8") as f:
                    page = f.read().replace("<head>", "<head>" + DRIVER, 1)
                return self._send(page.encode(), "text/html")
            return super().do_GET()

        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.startswith("/_t/result"):
                q = dict(kv.split("=", 1) for kv in self.path.split("?")[1].split("&"))
                run.capture = np.frombuffer(body, "<f4").reshape(2, int(q["n"])).astype(float)
                run.titles = unquote(q["titles"]).split(",")
                run.media = json.loads(unquote(q["media"]))
            elif self.path.startswith("/_t/done"):
                run.status = body.decode()
                done.set()
            self._send(b"ok", "text/plain")

        def _send(self, data: bytes, ctype: str) -> None:
            try:
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except ConnectionError:                            # the page reloaded meanwhile
                pass

    class Server(http.server.ThreadingHTTPServer):
        def handle_error(self, request: Any, client_address: Any) -> None:
            pass                                               # the page reloading cuts a transfer short

    srv = Server(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    prof = tempfile.mkdtemp(prefix="spatial-gapless-")
    url = f"http://127.0.0.1:{srv.server_address[1]}/index.html?mode={mode}&n={len(files)}"
    proc = subprocess.Popen([exe, "--headless=new", "--disable-gpu", "--autoplay-policy=no-user-gesture-required",
                             f"--user-data-dir={prof}", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    done.wait(timeout=90)
    proc.kill()
    proc.wait()
    srv.shutdown()
    shutil.rmtree(prof, ignore_errors=True)
    return run


def silent_runs(y: Arr) -> list[tuple[int, int]]:
    """Stretches (first, end sample) below -60 dBFS inside the recording, longer than 1 ms."""
    quiet = np.max(np.abs(y), axis=0) < 1e-3
    d = np.diff(np.concatenate([[0], quiet.astype(int), [0]]))
    starts, ends = np.where(d == 1)[0], np.where(d == -1)[0]
    return [(int(a), int(b)) for a, b in zip(starts, ends) if b - a > FS // 1000]


def click_quanta(y: Arr) -> tuple[list[float], float]:
    """Times (s) of render quanta with energy above 12 kHz (the input has none), and the worst, in dB re signal."""
    h = sosfilt(butter(8, 12000, btype="high", fs=FS, output="sos"), y, axis=1)
    q = 128
    nq = h.shape[1] // q
    e_hf = np.sum(h[:, :nq * q].reshape(2, nq, q) ** 2, axis=(0, 2))
    e_all = np.sum(y[:, :nq * q].reshape(2, nq, q) ** 2, axis=(0, 2))
    r = 10 * np.log10(e_hf / np.mean(e_all) + 1e-30)
    return [round(float(i) * q / FS, 2) for i in np.where(r > -60)[0]], float(r.max())


def media_ok(m: dict[str, Any]) -> bool:
    """The OS media controls: handlers there, jumps landed, position reported."""
    scrub, back = float(m["afterScrub"]), float(m["afterBack"])
    pos: list[dict[str, float] | None] = m["positions"]
    told = [p for p in pos if p is not None]
    told_scrub = any(abs(p["position"] - 4.0) < 1e-6 and abs(p["duration"] - 8.0) < 0.01 for p in told)
    print(f"{'':19s}  handlers {m['handlers']}")
    print(f"{'':19s}  scrub 3 -> 3.5 -> 4 s: {m['scrubSeeks']} jump(s), at {scrub:.2f} s 0.6 s later"
          f" (expected 1 jump, ~4.6 s); back 2 s: moved {back - scrub:+.2f} s in 0.6 s (expected ~-1.4)")
    print(f"{'':19s}  position reported {len(told)} times, scrub target 4.0 s of 8.0 s among them: {told_scrub}")
    return ({"seekto", "seekforward", "seekbackward"} <= set(m["handlers"])
            and m["scrubSeeks"] == 1 and 4.4 <= scrub <= 4.8
            and -1.6 <= back - scrub <= -1.2 and told_scrub)


def main() -> int:
    exe = next((c for c in CHROME if os.path.exists(c)), None)
    if not exe:
        print("no Chrome/Edge found")
        return 2
    ok = True

    for mode in sys.argv[1:] or ("continuous-original", "continuous-spatial", "silence-original", "media-spatial"):
        parts = tracks(mode.split("-")[0])
        run = run_page(exe, mode, [wav_bytes(p) for p in parts])
        if run.status != "ok":
            print(f"{mode}: browser run failed: {run.status}")
            ok = False
            continue
        y = run.capture
        keep = np.max(np.abs(y), axis=0) > 1e-4
        y = y[:, np.argmax(keep):len(keep) - np.argmax(keep[::-1])]     # trim leading/trailing silence
        clicks, worst = click_quanta(y)
        runs = silent_runs(y)
        holes = [(b - a) / FS * 1000 for a, b in runs]
        order = run.titles[-len(parts):] == ["Alpha", "Beta", "Gamma"][:len(parts)]
        total = sum(p.shape[1] for p in parts) / FS
        print(f"{mode:19s}: tracks {' > '.join(run.titles[-len(parts):])}, clicks at {clicks} s (worst {worst:.1f} dB),"
              f" silences {[round(h) for h in holes]} ms, {y.shape[1] / FS:.2f} of {total:.2f} s heard")
        good = order and not clicks
        if mode.startswith("continuous"):
            good &= not holes                                  # no hole where the music runs on
        elif mode.startswith("media"):
            good &= media_ok(run.media)
        else:
            # each 300 ms silence comes through, lengthened by at most 40 ms
            good &= len(holes) == 2 and all(295 <= h <= 340 for h in holes)
            # the first note of each next track is not faded: near full level 10 ms in
            # (the test tracks rise over 5 ms)
            env = np.max(np.abs(y), axis=0)
            for k, (_, i0) in enumerate(runs, start=2):
                rise = env[i0:i0 + FS // 100].max() / env[i0:i0 + FS // 5].max()
                print(f"{'':19s}  track {k} onset: {20 * np.log10(rise):.1f} dB re full level after 10 ms")
                good &= rise > 10 ** (-3 / 20)
        ok &= good

    run = run_page(exe, "persist", [])
    try:
        st = json.loads(run.status)
        kept = st == {"amount": "60", "shown": "60", "original": True}
    except json.JSONDecodeError:
        st, kept = run.status, False
    print(f"persist            : after reload {st} (expected amount 60, original on)")
    ok &= kept

    print("\nGAPLESS TEST:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
