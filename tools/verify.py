"""
Objective checks of the pre-built spatial profile.

1. Timbre   - 1/3-octave magnitude deviation of the rendered sound vs. the
              original (centre/mono content and wide content).
2. Dynamics - short-term (400 ms) level trajectory of a strongly dynamic test
              signal before and after rendering: loudness range and the
              moment-to-moment level difference must match.
3. Peaks    - transient crest factor of drum hits (attack preservation).
"""

import json
import os
import struct
import sys
from typing import Any

import numpy as np
from numpy.typing import NDArray
from scipy.signal import fftconvolve

Arr = NDArray[Any]
Manifest = dict[str, Any]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROF = os.path.join(ROOT, "web", "profiles")


def rfft(x: Arr, n: int | None = None) -> Arr:
    return np.fft.rfft(x, n)


def read_wav_f32(path: str) -> tuple[Arr, int]:
    with open(path, "rb") as fh:
        b = fh.read()
    pos = 12
    fmt: tuple[int, ...] | None = None
    data: Arr | None = None
    while pos < len(b):
        cid, size = b[pos:pos + 4], struct.unpack("<I", b[pos + 4:pos + 8])[0]
        if cid == b"fmt ":
            fmt = struct.unpack("<HHIIHH", b[pos + 8:pos + 24])
        elif cid == b"data":
            data = np.frombuffer(b[pos + 8:pos + 8 + size], "<f4")
        pos += 8 + size + (size & 1)
    assert fmt is not None and data is not None, f"{path}: no fmt / data chunk"
    nch, fs = fmt[1], fmt[2]
    return data.reshape(-1, nch).T.astype(float), fs


def load_profile(man: Manifest, fs: int, yaw: int = 0) -> Arr:
    """8 x N array for one head orientation: direct (4) + space = early + tail (4)."""
    files = man["files"][str(fs)]
    near, fs_n = read_wav_f32(os.path.join(PROF, files["near"]))
    tail, fs_t = read_wav_f32(os.path.join(PROF, files["tail"]))
    assert fs_n == fs_t == fs
    k = man["yaws"].index(yaw) * 8
    n = max(near.shape[1], tail.shape[1])
    ir = np.zeros((8, n))
    ir[0:4, :near.shape[1]] = near[k:k + 4]
    ir[4:8, :near.shape[1]] += near[k + 4:k + 8]
    ir[4:8, :tail.shape[1]] += tail
    return ir


def render(x: Arr, ir: Arr, amount: float, gain: float) -> Arr:
    """x: (2, n). True-stereo convolution exactly as the browser graph does."""
    L, R = x
    out = np.zeros((2, len(L) + ir.shape[1] - 1))
    for ear in (0, 1):
        for i, src in ((0, L), (1, R)):
            h = ir[i * 2 + ear] + amount * ir[4 + i * 2 + ear]
            out[ear] += fftconvolve(src, h)
    return out[:, :len(L)] * gain


def third_oct_db(sig: Arr, fs: int) -> tuple[Arr, Arr]:
    spec = np.abs(np.fft.rfft(sig)) ** 2
    f = np.fft.rfftfreq(len(sig), 1 / fs)
    centres = 1000 * 2 ** (np.arange(-15, 13) / 3)  # 31.5 Hz .. 16 kHz
    out: list[float] = []
    for c in centres:
        m = (f >= c * 2 ** (-1 / 6)) & (f < c * 2 ** (1 / 6))
        out.append(float(10 * np.log10(np.mean(spec[m]) + 1e-20)))
    return centres, np.array(out)


def st_level(x: Arr, fs: int, win: float = 0.4, hop: float = 0.1) -> Arr:
    n, h = int(win * fs), int(hop * fs)
    e = np.sum(x ** 2, axis=0)
    lv = [float(10 * np.log10(np.mean(e[i:i + n]) + 1e-12)) for i in range(0, e.size - n, h)]
    return np.array(lv)


def lra(v: Arr) -> float:
    """loudness range, EBU-style (10th to 95th percentile of short-term levels)"""
    return float(np.percentile(v, 95) - np.percentile(v, 10))


def crest(v: Arr) -> float:
    """sample-peak crest factor, dB"""
    return float(20 * np.log10(np.max(np.abs(v)) / np.sqrt(np.mean(v ** 2))))


def check(man: Manifest) -> bool:
    fs = 48000
    ir = load_profile(man, fs, 0)
    loud = man["loudness"][str(fs)]
    rng = np.random.default_rng(1)
    ok = True

    for amount in (0.0, 1.0):
        comp = float(1 / np.sqrt(loud[f"{amount:.2f}"]))
        print(f"\n=== amount {amount:.0%}  (static gain {20 * np.log10(comp):+.2f} dB) ===")

        # ---- 1. timbre ----------------------------------------------------
        n = fs * 8
        pink = np.fft.irfft(np.fft.rfft(rng.standard_normal(n)) /
                            np.sqrt(np.maximum(np.fft.rfftfreq(n, 1 / fs), 20)), n)
        pink /= np.std(pink)
        for label, x in (("centre (mono) ", np.stack([pink, pink])),
                         ("wide (L only)  ", np.stack([pink, 0 * pink]))):
            y = render(x, ir, amount, comp)
            c, a = third_oct_db(np.concatenate([x[0], x[1]]), fs)
            _, b = third_oct_db(np.concatenate([y[0], y[1]]), fs)
            d = b - a
            sel = (c >= 40) & (c <= 16000)
            d = d - np.mean(d[(c >= 200) & (c <= 4000)])
            dev = np.max(np.abs(d[sel]))
            print(f"  timbre {label}: max 1/3-oct deviation 40 Hz-16 kHz = {dev:4.2f} dB"
                  f"   (rms {np.sqrt(np.mean(d[sel] ** 2)):.2f} dB)")
            if amount == 0.0 and dev > 3.0:
                ok = False

        # ---- 2. dynamics --------------------------------------------------
        t = np.arange(fs * 30) / fs
        env = 10 ** ((-30 + 28 * (0.5 + 0.5 * np.sin(2 * np.pi * t / 7.0))) / 20)  # 28 dB swells
        env *= np.where((t % 10) < 1.0, 0.05, 1.0)                                  # sudden drops
        mus = rng.standard_normal((2, t.size)) * 0.3 + rng.standard_normal(t.size) * 0.7
        x = mus * env
        y = render(x, ir, amount, comp)
        lx, ly = st_level(x, fs), st_level(y, fs)
        diff = ly - lx
        p99 = np.percentile(np.abs(diff - diff.mean()), 99)
        print(f"  dynamics: LRA in {lra(lx):5.2f} LU -> out {lra(ly):5.2f} LU ;"
              f" level-tracking error sd {np.std(diff):.2f} dB, p99 |err| {p99:.2f} dB")
        if abs(lra(lx) - lra(ly)) > 1.0:
            ok = False

        # ---- 3. transients ------------------------------------------------
        k = np.zeros(fs * 4)
        for s in range(0, k.size - fs // 2, fs // 2):
            tt = np.arange(fs // 4) / fs
            k[s:s + tt.size] += (np.sin(2 * np.pi * (55 + 90 * np.exp(-tt * 40)) * tt)
                                 * np.exp(-tt * 18))
            k[s:s + 200] += rng.standard_normal(200) * np.exp(-np.arange(200) / 40) * 0.5
        x = np.stack([k, k]) * 0.9
        y = render(x, ir, amount, comp)

        def env_crest(v: Arr) -> float:
            e = np.sum(np.atleast_2d(v) ** 2, axis=0)
            w = int(0.001 * fs)
            env = np.convolve(e, np.ones(w) / w, mode="same")
            return float(10 * np.log10(np.max(env) / np.mean(env)))
        print(f"  transients: sample-peak crest in {crest(x):5.2f} dB -> out {crest(y):5.2f} dB ;"
              f" 1 ms envelope crest (punch) in {env_crest(x):5.2f} dB -> out {env_crest(y):5.2f} dB")
        if abs(env_crest(x) - env_crest(y)) > 1.5:
            ok = False

    # ---- 4. spatial impression ---------------------------------------------
    print("\n=== spatial impression (amount 100%) ===")

    def iacc(left: Arr, right: Arr, a: float, b: float) -> float:
        lo, hi = int(a * fs), int(b * fs)
        left, right = left[lo:hi], right[lo:hi]
        lag = int(0.001 * fs)
        c = np.correlate(left, np.pad(right, lag), mode="valid")
        return float(np.max(np.abs(c)) / np.sqrt(np.sum(left * left) * np.sum(right * right)))

    for label, (wl, wr) in (("centre source", (1, 1)), ("wide source  ", (1, 0))):
        el: Arr = wl * (ir[0] + ir[4]) + wr * (ir[2] + ir[6])
        er: Arr = wl * (ir[1] + ir[5]) + wr * (ir[3] + ir[7])
        print(f"  {label}: IACC early(0-80ms) {iacc(el, er, 0, 0.08):.2f}"
              f"  late(80ms-) {iacc(el, er, 0.08, 1.0):.2f}   [plain headphones: 1.00 / in-head]")
    # interaural cues of the front stage, input L only, direct component
    hl: Arr = ir[0]
    hr: Arr = ir[1]
    lag = int(0.001 * fs)
    c = np.correlate(hl, np.pad(hr, lag), mode="valid")
    itd = (lag - np.argmax(np.abs(c))) / fs * 1e6
    # below ~1.5 kHz the ITD is the dominant lateral cue (duplex theory):
    # interaural phase delay over 300 Hz - 1 kHz, + = left ear leads
    nf = 1 << 15
    fr = np.fft.rfftfreq(nf, 1 / fs)
    band = (fr >= 300) & (fr <= 1000)
    x = rfft(hl, nf) * np.conj(rfft(hr, nf))
    itd_lf = float(np.median(np.unwrap(np.angle(x[band])) / (2 * np.pi * fr[band]))) * 1e6
    ild = 10 * np.log10(np.sum(hl ** 2) / np.sum(hr ** 2))
    print(f"  front-left virtual speaker: low-frequency ITD {itd_lf:+.0f} us (broadband peak {itd:+.0f} us),"
          f" ILD {ild:+.1f} dB   [real speaker at 32 deg: ~300-400 us at low frequencies]")
    if not 200 <= itd_lf <= 550:
        print("  !! front stage ITD out of range")
        ok = False
    # bass bypass: one-sided low end must keep its level (no crossfeed loss)
    nb = 1 << 16
    fb = np.fft.rfftfreq(nb, 1 / fs)
    H = [rfft(ir[k] + ir[4 + k], nb) for k in range(4)]     # LL LR RL RR, amount 100 %
    lo = (fb >= 25) & (fb <= 60)

    def lvl(h: Arr) -> float:
        return float(10 * np.log10(np.mean(np.abs(h[lo]) ** 2)))

    side_db = lvl(H[0])                                              # L only -> left ear
    cent_db = lvl(H[0] + H[2])          # same bass on both channels -> left ear (original: equal)
    print(f"  sub-bass 25-60 Hz at the ear: one-sided {side_db:+.2f} dB, centre {cent_db:+.2f} dB"
          f" (difference {side_db - cent_db:+.2f} dB;"
          f" crossfeed into the other ear {lvl(H[1]) - side_db:+.1f} dB)")
    if abs(side_db - cent_db) > 1.0:
        print("  !! one-sided bass loses level")
        ok = False
    e_dir = np.sum(ir[0:4] ** 2)
    e_sp = np.sum(ir[4:8] ** 2)
    print(f"  direct-to-space energy ratio {10 * np.log10(e_dir / e_sp):+.1f} dB")

    # ---- 5. head tracking: the stage must stay put in the room -------------
    print("\n=== head tracking (pre-rendered orientations, direct sound of a centre source) ===")
    print("  head yaw |  ITD      | ILD")
    n = 1 << 16
    base: dict[int, Arr] = {}
    yaws: list[int] = man["yaws"]
    for yaw in yaws:
        h = load_profile(man, fs, yaw)
        el = h[0] + h[2]                           # centre (mono) source, direct part
        er = h[1] + h[3]
        lag = int(0.001 * fs)
        c = np.correlate(el, np.pad(er, lag), mode="valid")
        itd = (lag - np.argmax(np.abs(c))) / fs * 1e6
        ild = 10 * np.log10(np.sum(el ** 2) / np.sum(er ** 2))
        spec = np.abs(rfft(el, n)) ** 2 + np.abs(rfft(er, n)) ** 2
        fr = np.fft.rfftfreq(n, 1 / fs)
        cs = 1000 * 2 ** (np.arange(-12, 13) / 3)
        base[yaw] = np.array([10 * np.log10(np.mean(spec[(fr >= c_ * 2 ** -(1 / 6)) & (fr < c_ * 2 ** (1 / 6))]))
                              for c_ in cs])
        if yaw % 20 == 0:
            print(f"  {yaw:+4d} deg | {itd:+5.0f} us | {ild:+5.1f} dB")
    b0 = base[0]
    devs = {y: np.sqrt(np.mean((b - b0 - np.mean(b - b0)) ** 2)) for y, b in base.items()}
    print("  overall timbre change when turning the head (rms dB): "
          + ", ".join(f"{y:+d}: {v:.1f}" for y, v in devs.items() if y % 20 == 0))
    # sign check: turning the head left moves the stage to the right ear
    h = load_profile(man, fs, 30)
    el = h[0] + h[2]
    er = h[1] + h[3]
    if not np.sum(er ** 2) > np.sum(el ** 2):
        print("  !! head-turn direction is wrong")
        ok = False

    return ok


def main() -> None:
    with open(os.path.join(PROF, "manifest.json"), encoding="utf-8") as fh:
        man: Manifest = json.load(fh)
    hrtfs: list[dict[str, Any]] = man.get("hrtfs") or [
        {"id": "default", "label": "", "files": man["files"], "loudness": man["loudness"]}]
    ok = True
    for h in hrtfs:
        print(f"\n################ HRTF: {h['id']} {h.get('label', '')} ################")
        res = check({**man, "files": h["files"], "loudness": h["loudness"]})
        print(f"  -> {h['id']}: {'PASS' if res else 'FAIL'}")
        ok &= res
    print("\nRESULT:", "PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
