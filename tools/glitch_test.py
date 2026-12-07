"""
Click / dropout test for head tracking, in headless Chrome.

Scenarios: still, slow movement, a fast head shake (~380 deg/s), the same
with a busy main thread, a fast turn followed by a held head (the engine
must settle on the held direction without further updates), switching
the measured head (HRTF) twice while playing, and pause / resume / seeking
as the app does them: fade out, hold the output shut, open it once the
stream runs cleanly (plus the same without, for comparison).

A band-limited test signal (all content < 4 kHz) is played through the real
engine while the head yaw is swept continuously (+-45 deg, 60 updates/s, as a
webcam tracker would). Every stage of the spatial renderer is linear, so it
cannot create energy above 12 kHz from this input: any burst of energy up
there is a click, a discontinuity or a dropout.

    python tools/glitch_test.py
"""

import http.server
import io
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
DUR = 10.0
CHROME = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]
MODES = ("still", "move", "fast", "fast+load", "hold", "hrtf", "transport", "transport-raw")


@dataclass
class Results:
    """What the browser posts back."""
    captures: dict[str, Arr] = field(default_factory=lambda: dict[str, Arr]())
    awake: dict[str, int] = field(default_factory=lambda: dict[str, int]())   # slots running at the end
    settle: tuple[float, float] = (0.0, 0.0)          # 'hold': weights of the 35 / 40 deg slots
    hid: str = ""                                     # 'hrtf': active set at the end
    status: str = "timeout"


HARNESS = """<!DOCTYPE html><html><body><script type="module">
import { SpatialEngine } from '/js/engine.js';
const post = (path, body) => fetch(path, { method: 'POST', body });
async function run(mode) {
  const audio = new Audio('/_g/song.wav');
  const eng = new SpatialEngine(audio);
  await eng.init();
  const ctx = eng.ctx;
  // recorder on the audio thread (a ScriptProcessor would run on the busy main
  // thread and drop blocks itself, which is not an engine glitch)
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
  let on = false;
  rec.port.onmessage = (e) => { if (!on) return; chunks[0].push(e.data[0]); chunks[1].push(e.data[1]); };
  eng.out.connect(rec);
  await eng.resume();
  on = true;
  await audio.play();
  const t0 = performance.now();
  let held = false;
  if (mode === 'hrtf') {   // switch the measured head twice while playing
    setTimeout(() => eng.setHrtf('h003'), 3000);
    setTimeout(() => eng.setHrtf('ku100'), 6500);
  }
  if (mode.startsWith('transport')) {   // pause, resume and two jumps, as the app does them
    const soft = mode === 'transport';
    const wait = (sec) => new Promise((r) => setTimeout(r, sec * 1000));
    const seek = async (t) => {
      if (soft) { await eng.fadeOut(); await eng.hold(); }
      audio.currentTime = t;
      if (soft) eng.open();
    };
    (async () => {
      await wait(2); if (soft) await eng.fadeOut(); audio.pause();
      await wait(1); if (soft) await eng.hold(); await audio.play(); if (soft) eng.open();
      await wait(1.5); await seek(audio.currentTime + 2);
      await wait(1.5); await seek(Math.max(0, audio.currentTime - 3));
    })();
  }
  const timer = ['still', 'hrtf', 'transport', 'transport-raw'].includes(mode) ? null : setInterval(() => {
    const t = (performance.now() - t0) / 1000;
    if (mode === 'hold') {
      if (t < 3) eng.setYaw(60 * Math.sin(2 * Math.PI * t));
      else if (!held) { held = true; eng.setYaw(37); }
    }
    else if (mode === 'move') eng.setYaw(45 * Math.sin(2 * Math.PI * t / 2.5) + 3 * Math.sin(2 * Math.PI * t * 1.7));
    else eng.setYaw(60 * Math.sin(2 * Math.PI * t * 1.0));             // fast head shake, ~380 deg/s peak
    if (mode === 'fast+load') {                                         // busy main thread
      const b = performance.now();
      while (performance.now() - b < 10) {}
    }
  }, 1000 / 60);
  await new Promise((r) => audio.addEventListener('ended', r, { once: true }));
  clearInterval(timer);
  // after a fast turn and a still head, the engine must settle on the held direction by itself
  const w = new Map(eng.slots.map((s) => [eng.yaws[s.set], s.target]));
  const hid = mode === 'hrtf' ? `&hid=${eng.set.id}` : '';
  const settle = mode === 'hold' ? `&w35=${(w.get(35) || 0).toFixed(3)}&w40=${(w.get(40) || 0).toFixed(3)}` : '';
  const awake = `&awake=${eng.slots.filter((s) => s.awake).length}`;
  await new Promise((r) => setTimeout(r, 300));   // let queued blocks arrive
  on = false;
  const n = chunks[0].reduce((s, a) => s + a.length, 0);
  const out = new Float32Array(2 * n);
  let o = 0; for (const a of chunks[0]) { out.set(a, o); o += a.length; }
  for (const a of chunks[1]) { out.set(a, o); o += a.length; }
  await post(`/_g/result?mode=${mode}&fs=${ctx.sampleRate}&n=${n}${settle}${hid}${awake}`, out.buffer);
  await ctx.close();
}
try {
  for (const m of ['still', 'move', 'fast', 'fast+load', 'hold', 'hrtf', 'transport', 'transport-raw']) await run(m);
  await post('/_g/done', 'ok');
} catch (e) { await post('/_g/done', 'ERR ' + e); }
</script></body></html>"""


def make_signal() -> Arr:
    rng = np.random.default_rng(5)
    n = int(FS * DUR)
    t = np.arange(n) / FS
    x = np.zeros((2, n))
    for k, f0 in enumerate([110, 220, 330, 440, 660, 880, 1320]):
        x[k % 2] += np.sin(2 * np.pi * f0 * t + k) * 0.08
        x[(k + 1) % 2] += np.sin(2 * np.pi * f0 * t + 2 * k) * 0.04
    x += rng.standard_normal((2, n)) * 0.05
    x = sosfiltfilt(butter(8, 3500, fs=FS, output="sos"), x, axis=1)   # nothing above ~4 kHz
    fade = np.minimum(1, np.minimum(t, t[-1] - t) / 0.05)               # no edge clicks
    return (x * fade / np.max(np.abs(x)) * 0.8).astype(np.float32)


def main() -> int:
    sig = make_signal()
    buf = io.BytesIO()
    wavfile.write(buf, FS, sig.T)
    song = buf.getvalue()
    results, done = Results(), threading.Event()

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *a: Any, **k: Any) -> None:
            self.extensions_map = {**self.extensions_map,
                                   ".js": "text/javascript", ".json": "application/json", ".wav": "audio/wav"}
            super().__init__(*a, directory=WEB, **k)           # handles the request

        def log_message(self, format: str, *args: Any) -> None:
            pass

        def do_GET(self) -> None:
            if self.path.startswith("/_g/song.wav"):
                return self._send(song, "audio/wav")
            if self.path.startswith("/_g.html"):
                return self._send(HARNESS.encode(), "text/html")
            return super().do_GET()

        def do_POST(self) -> None:
            body = self.rfile.read(int(self.headers["Content-Length"]))
            if self.path.startswith("/_g/result"):
                q = dict(kv.split("=", 1) for kv in unquote(self.path.split("?")[1]).split("&"))
                if "hid" in q:
                    results.hid = q["hid"]
                if "w35" in q:
                    results.settle = (float(q["w35"]), float(q["w40"]))
                results.awake[q["mode"]] = int(q.get("awake", -1))
                results.captures[q["mode"]] = np.frombuffer(body, "<f4").reshape(2, int(q["n"])).astype(float)
            elif self.path.startswith("/_g/done"):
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
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    exe = next((c for c in CHROME if os.path.exists(c)), None)
    if not exe:
        print("no Chrome/Edge found")
        return 2
    prof = tempfile.mkdtemp(prefix="spatial-glitch-")
    proc = subprocess.Popen([exe, "--headless=new", "--disable-gpu", "--autoplay-policy=no-user-gesture-required",
                             f"--user-data-dir={prof}", f"http://127.0.0.1:{srv.server_address[1]}/_g.html"],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ok_run = done.wait(timeout=420)
    proc.kill()
    proc.wait()
    srv.shutdown()
    shutil.rmtree(prof, ignore_errors=True)
    if not ok_run or results.status != "ok":
        print("browser run failed:", results.status)
        return 1

    hp = butter(8, 12000, btype="high", fs=FS, output="sos")
    ok = True
    for mode in MODES:
        y = results.captures[mode]
        keep = np.max(np.abs(y), axis=0) > 1e-4
        y = y[:, np.argmax(keep):len(keep) - np.argmax(keep[::-1])]     # trim leading/trailing silence
        h = sosfilt(hp, y, axis=1)
        q = 128
        nq = h.shape[1] // q
        e_hf = np.sum(h[:, :nq * q].reshape(2, nq, q) ** 2, axis=(0, 2))
        e_all = np.sum(y[:, :nq * q].reshape(2, nq, q) ** 2, axis=(0, 2)) + 1e-20
        ratio_db = 10 * np.log10(e_hf / np.mean(e_all) + 1e-30)
        clicks = int(np.sum(ratio_db > -60))
        print(f"{mode:9s}: {nq} render quanta, worst HF burst {ratio_db.max():6.1f} dB re signal,"
              f" quanta with clicks (> -60 dB): {clicks}")
        if mode == "transport-raw":
            print("           (same actions without fades, for comparison only)")
        else:
            ok &= clicks == 0
    w35, w40 = results.settle
    settled = abs(w35 - 0.6) < 1e-3 and abs(w40 - 0.4) < 1e-3
    print(f"\nhold: after a fast turn, head held at +37 deg -> weights 35 deg {w35:.3f},"
          f" 40 deg {w40:.3f} (expected 0.600 / 0.400): {'settled' if settled else 'NOT settled'}")
    ok &= settled
    aw = results.awake
    lean = aw.get("still") == 1 and aw.get("hold") == 2
    print(f"idle slots asleep: still head -> {aw.get('still')} of 8 slots running (expected 1),"
          f" held at +37 deg -> {aw.get('hold')} (expected 2)")
    ok &= lean
    switched = results.hid == "ku100"
    print(f"hrtf: switched while playing -> active set at the end: {results.hid} (expected ku100)")
    ok &= switched
    print("\nGLITCH TEST:", "PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
