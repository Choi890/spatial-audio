"""
Offline spatial-profile builder.

Renders, once and ahead of time, a set of "true-stereo" binaural room
impulse responses (BRIRs).  At playback the browser only convolves the
song with these pre-made responses - the music itself is never analysed.

Signal model (all linear & time-invariant, so it folds into 4 IRs/component):

    stereo in (L, R)
      -> virtual front pair at +-32 deg      (measured HRTF, onset-aligned
                                             interpolation; several heads offered)
      -> image-source early reflections of that pair in a shoebox room
      -> static upmix to side / rear / height "envelopment" speakers
         (L - kR matrix, delayed, velvet-noise decorrelated)
      -> binaural diffuse late tail (per-octave RT60, diffuse-field coherence)
      -> bass bypass: below 80 Hz the original L/R go straight to the ears
         (LR4 crossover, time-aligned with the direct sound)
      -> neutrality EQ: M/S shuffler (separate minimum-phase 1/3-oct inverse
         of the mid and side paths) so the original timbre is preserved for
         centre and wide content alike, plus spectral balancing of the room.

Output per sample rate: one 8-channel float32 WAV
    ch0..3  direct  : L->earL, L->earR, R->earL, R->earR
    ch4..7  space   : L->earL, L->earR, R->earL, R->earR
plus web/profiles/manifest.json with layout + static loudness data.
"""

import json
import os
import struct
from typing import Any, NotRequired, TypedDict

import numpy as np
from numpy.typing import NDArray

Arr = NDArray[Any]               # real or complex array (spectra, responses)
Pair = list[list[Arr]]           # X[input][ear], input 0 = L, 1 = R; ear 0 = left

C = 343.0          # speed of sound, m/s
HEAD_A = 0.0875    # head radius, m
OCT = np.array([63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000], float)
RATES = (44100, 48000)


class Profile(TypedDict):
    id: str
    space_db: float
    room: tuple[float, float, float]
    listener: tuple[float, float, float]
    front_az: float
    front_r: float
    wall_alpha: list[float]
    floor_alpha: list[float]
    ceil_alpha: list[float]
    rt60: list[float]
    drr_db: float
    order: int
    scatter: float
    tail_hp: float
    # name, az, el, gain, delay ms, k, hp Hz, lp Hz
    env: list[tuple[str, float, float, float, float, float, float, float]]


class Speaker(TypedDict):
    role: str
    az: float
    el: float
    gain: float


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "web", "profiles")

# --------------------------------------------------------------------------
# the one spatial profile
#   a medium, well-diffused room (~12 x 9.5 x 5.5 m) with the listener in the
#   middle of the mix: a stable front stage, lateral / rear / overhead
#   envelopment, and a short, smooth decay that never smears the music.
# --------------------------------------------------------------------------
PROFILE: Profile = {
    "id": "spatial", "space_db": -4.0,
    "room": (12.0, 9.5, 5.5), "listener": (5.6, 4.75, 1.25),
    "front_az": 32.0, "front_r": 2.0,
    "wall_alpha": [0.12, 0.16, 0.22, 0.28, 0.32, 0.35, 0.38, 0.42, 0.48],
    "floor_alpha": [0.06, 0.10, 0.16, 0.25, 0.32, 0.36, 0.38, 0.40, 0.44],
    "ceil_alpha": [0.18, 0.28, 0.38, 0.42, 0.44, 0.44, 0.45, 0.47, 0.50],
    "rt60": [0.9, 0.86, 0.82, 0.78, 0.74, 0.68, 0.58, 0.45, 0.32],
    "drr_db": 4.0, "order": 3, "scatter": 0.35, "tail_hp": 110.0,
    "env": [
        ("side", 95.0, 5.0, 0.30, 11.0, 0.55, 180.0, 14000.0),
        ("rear", 145.0, 0.0, 0.20, 19.0, 0.55, 200.0, 9000.0),
        ("top", 50.0, 50.0, 0.18, 7.0, 0.25, 900.0, 16000.0),
    ],
}


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def unit(az_deg: float, el_deg: float) -> Arr:
    az, el = np.radians(az_deg), np.radians(el_deg)
    return np.array([np.cos(el) * np.cos(az), np.cos(el) * np.sin(az), np.sin(el)])


def interp_oct(values: list[float], f: Arr) -> Arr:
    """log-frequency interpolation of octave-band values onto f."""
    lf = np.log2(np.maximum(f, 1.0))
    return np.interp(lf, np.log2(OCT), np.asarray(values, float))


def bell_db(f: Arr, fc: float, gain_db: float, q: float) -> Arr:
    """smooth log-frequency bell, in dB."""
    x = np.log2(np.maximum(f, 1.0) / fc) * q * 1.6
    return gain_db * np.exp(-0.5 * x * x)


def shelf_db(f: Arr, fc: float, gain_db: float, high: bool = True) -> Arr:
    x = np.log2(np.maximum(f, 1.0) / fc) * 2.5
    s = 0.5 * (1.0 + np.tanh(x))
    return gain_db * (s if high else 1.0 - s)


def hp_mag(f: Arr, fc: float, order: int = 1) -> Arr:
    r = (f / fc) ** 2
    return (r / (1.0 + r)) ** (0.5 * order)


def lp_mag(f: Arr, fc: float, order: int = 1) -> Arr:
    r = (f / fc) ** 2
    return (1.0 / (1.0 + r)) ** (0.5 * order)


def lr4(f: Arr, fc: float) -> tuple[Arr, Arr]:
    """Linkwitz-Riley 4th-order crossover (complex low-pass, high-pass).
    LP + HP is an all-pass: flat magnitude, so the two bands rejoin cleanly."""
    s = 1j * f / fc
    den = s * s + np.sqrt(2) * s + 1
    return (1 / den) ** 2, (s * s / den) ** 2


BASS_FC = 80.0     # Hz: below this the original passes straight through


EARS: dict[int, Arr] = {0: np.array([0.0, 1.0, 0.0]), 1: np.array([0.0, -1.0, 0.0])}  # 0=left, 1=right


def hrtf_model(vec: Arr, f: Arr, ear: int) -> Arr:
    """Structural HRTF (Brown & Duda style) for a unit direction, one ear.
    Returns complex response on grid f, relative to the head centre."""
    vec = vec / np.linalg.norm(vec)
    w = 2 * np.pi * f
    psi = np.arccos(np.clip(np.dot(vec, EARS[ear]), -1.0, 1.0))

    # Woodworth ITD
    if psi < np.pi / 2:
        tau = -HEAD_A / C * np.cos(psi)
    else:
        tau = HEAD_A / C * (psi - np.pi / 2)

    # head shadow (one-pole/one-zero)
    a_min, t_min = 0.1, np.radians(150.0)
    alpha = (1 + a_min / 2) + (1 - a_min / 2) * np.cos(psi / t_min * np.pi)
    w0 = C / HEAD_A
    hs = (1 + 1j * alpha * w / (2 * w0)) / (1 + 1j * w / (2 * w0))

    az = np.degrees(np.arctan2(vec[1], vec[0]))
    el = np.degrees(np.arcsin(np.clip(vec[2], -1, 1)))
    az_f = az if abs(az) <= 90 else np.sign(az) * (180 - abs(az))

    # pinna echoes (scaled to stay gentle)
    rho = [0.5, -1.0, 0.5, -0.25, 0.25]
    An = [1.0, 5.0, 5.0, 5.0, 5.0]
    Bn = [2.0, 4.0, 7.0, 11.0, 13.0]
    Dn = [1.0, 0.5, 0.5, 0.5, 0.5]
    hp = np.ones_like(w, dtype=complex)
    for r_, a_, b_, d_ in zip(rho, An, Bn, Dn):
        tn = (a_ * np.cos(np.radians(az_f) / 2) * np.sin(np.radians(d_ * (90 - el))) + b_) / 44100.0
        hp += 0.4 * r_ * np.exp(-1j * w * tn) * lp_mag(f, 16000.0)

    # shoulder / torso reflection (low-passed)
    taz = abs(az)
    ts = 1.2e-3 * (180 - taz) / 180 * (1 - 0.00004 * ((el - 80) * 180 / (180 + taz)) ** 2)
    ts = max(ts, 2.0e-4)
    torso = 0.22 * lp_mag(f, 2500.0, 2) * np.exp(-1j * w * ts)

    # Blauert directional bands (front / back / above)
    ca = np.cos(np.radians(az)) * np.cos(np.radians(el))
    wf, wr, wu = max(0.0, ca), max(0.0, -ca), max(0.0, np.sin(np.radians(el)))
    db = (wf * bell_db(f, 4000, 1.5, 1.0)
          + wr * (bell_db(f, 1000, 1.5, 1.0) + shelf_db(f, 6000, -4.0))
          + wu * bell_db(f, 8000, 3.0, 1.5))

    return hs * (hp + torso) * 10 ** (db / 20) * np.exp(-1j * w * tau)


# ---- measured HRTFs ---------------------------------------------------------
# Several measured heads are offered, because the best HRTF differs from
# listener to listener (pinna shape). Each one gets its own complete set of
# responses, neutrality EQ and loudness data; nothing else differs.
HRTF_DIR = os.path.join(ROOT, "tools", "hrtf")


class HrtfSpec(TypedDict):
    id: str
    label: str
    note: str
    src: str
    sym: NotRequired[bool]


HRTFS: list[HrtfSpec] = [
    {"id": "kemar", "label": "KEMAR", "note": "MIT KEMAR dummy head (default)", "src": "mit"},
    {"id": "ku100", "label": "KU100", "note": "Neumann KU100 dummy head, SADIE II", "src": "sadie-ku100.hrir"},
    {"id": "h003", "label": "Listener A", "note": "human subject 003, SADIE II",
     "src": "sadie-human-003.hrir", "sym": True},
    {"id": "h009", "label": "Listener B", "note": "human subject 009, SADIE II",
     "src": "sadie-human-009.hrir", "sym": True},
]
ACTIVE = {"id": "kemar"}          # HRTF used by hrtf(); set per build
PRE = 16                          # samples kept before the onset of an aligned HRIR


def _resample(h: Arr, src_fs: int, fs: int) -> Arr:
    if src_fs == fs:
        return h
    from fractions import Fraction

    from scipy.signal import resample_poly
    q = Fraction(fs, src_fs).limit_denominator(1000)
    return resample_poly(h, q.numerator, q.denominator, axis=-1)


def _load_mit(fs: int) -> tuple[Arr, Arr, Arr]:
    """MIT KEMAR compact set (Gardner & Martin, 1994): right hemisphere,
    mirrored to the left. Returns az (+ = left), el, ir[n, 2, taps]."""
    from scipy.io import wavfile
    d0 = os.path.join(HRTF_DIR, "kemar_compact")
    az: list[float] = []
    el: list[float] = []
    ir: list[Arr] = []
    for d in os.listdir(d0):
        e = int(d[4:])
        for fn in sorted(os.listdir(os.path.join(d0, d))):
            a = int(fn.split("e")[1][:3])          # clockwise, + = right
            r, h = wavfile.read(os.path.join(d0, d, fn))
            h = _resample(h.astype(float).T / 32768.0, r, fs)   # ch0: left ear
            az.append(-a)
            el.append(e)
            ir.append(h)
            if 0 < a < 180:                        # mirror image on the left
                az.append(a)
                el.append(e)
                ir.append(h[::-1])
    return np.array(az, float), np.array(el, float), np.array(ir)


def _load_sadie(fn: str, fs: int) -> tuple[Arr, Arr, Arr]:
    """SADIE II (University of York, Apache-2.0), diffuse-field compensated,
    compact float32 container: positions are (az + = right, el, r)."""
    with open(os.path.join(HRTF_DIR, "sadie", fn), "rb") as fh:
        raw = fh.read()
    magic, count, ch, taps, sr = struct.unpack_from("<8sIIII", raw, 0)
    assert magic == b"SAHRTF1\0" and ch == 2, fn
    off = struct.calcsize("<8sIIII")
    pos = np.frombuffer(raw, "<f4", count * 3, off).reshape(count, 3).astype(float)
    ir = np.frombuffer(raw, "<f4", count * 2 * taps, off + count * 12).reshape(count, 2, taps)
    return -pos[:, 0], pos[:, 1], _resample(ir.astype(float), sr, fs)


class HrtfSet:
    """Onset-aligned interpolation of a measured HRIR set.

    HRIRs are aligned on their onset, mixed with bilinear weights in
    (elevation ring, azimuth), and the interpolated onset is re-applied as a
    fractional delay. At a measured direction the measured HRIR is returned
    (up to a constant PRE-sample shift); in between, ITD and spectrum move
    smoothly, so a 5 deg head-tracking grid never jumps between neighbours.
    """

    def __init__(self, az: Arr, el: Arr, ir: Arr, fs: int, symmetric: bool = False) -> None:
        self.fs = fs
        self.symmetric = symmetric
        az = (az + 180.0) % 360.0 - 180.0
        n, _, taps = ir.shape
        self.onset = np.zeros((n, 2))
        self.al = np.zeros((n, 2, taps + PRE))
        for k in range(n):
            for e in (0, 1):
                h = ir[k, e]
                o = int(np.argmax(np.abs(h) > 0.2 * np.max(np.abs(h))))
                lo = max(o - PRE, 0)
                seg = h[lo:]
                self.al[k, e, PRE - (o - lo):PRE - (o - lo) + len(seg)] = seg
                self.onset[k, e] = o
        rings: dict[int, list[int]] = {}
        for k in range(n):
            rings.setdefault(round(float(el[k])), []).append(k)
        # usable rings: full circles that are not a sparse extra ring next to
        # a dense one (it would make the azimuth interpolation coarse), plus poles
        self.rings: list[tuple[float, Arr, Arr]] = []
        for e in sorted(rings):
            ks = rings[e]
            dense = max(len(v) for e2, v in rings.items() if abs(e2 - e) <= 12)
            if (len(ks) >= 8 and len(ks) >= dense / 4) or abs(e) >= 85:
                ks = sorted(ks, key=lambda k: az[k])
                self.rings.append((float(e), np.array([az[k] for k in ks]), np.array(ks)))
        self.ring_el = np.array([r[0] for r in self.rings])

    @staticmethod
    def _ring_weights(ring: tuple[float, Arr, Arr], a: float) -> list[tuple[int, float]]:
        _, azs, ks = ring
        if len(ks) == 1:
            return [(int(ks[0]), 1.0)]
        j = int(np.searchsorted(azs, a))           # azs[j-1] <= a < azs[j], with wrap
        a0, a1 = azs[j - 1], azs[j % len(azs)]
        span = (a1 - a0) % 360.0 or 360.0
        w = ((a - a0) % 360.0) / span
        return [(int(ks[j - 1]), 1.0 - w), (int(ks[j % len(ks)]), w)]

    def weights(self, az: float, el: float) -> list[tuple[int, float]]:
        az = (az + 180.0) % 360.0 - 180.0
        re = self.ring_el
        if el <= re[0]:
            return self._ring_weights(self.rings[0], az)
        if el >= re[-1]:
            return self._ring_weights(self.rings[-1], az)
        i = int(np.searchsorted(re, el))
        we = (el - re[i - 1]) / (re[i] - re[i - 1])
        return ([(k, w * (1 - we)) for k, w in self._ring_weights(self.rings[i - 1], az)]
                + [(k, w * we) for k, w in self._ring_weights(self.rings[i], az)])

    def _mix(self, az: float, el: float, ear: int) -> tuple[Arr, float]:
        h = np.zeros(self.al.shape[2])
        tau = 0.0
        for k, w in self.weights(az, el):
            if w > 0:
                h += w * self.al[k, ear]
                tau += w * self.onset[k, ear]
        return h, tau

    def spectrum(self, az: float, el: float, ear: int, f: Arr) -> Arr:
        n = 2 * (len(f) - 1)
        h, tau = self._mix(az, el, ear)
        if self.symmetric:
            # average with the mirrored direction heard by the other ear:
            # removes measurement asymmetry (head not centred in the rig),
            # which the M/S neutrality EQ would otherwise magnify at low
            # frequencies, while keeping this listener's ear shape
            hm, tm = self._mix(-az, el, 1 - ear)
            h, tau = 0.5 * (h + hm), 0.5 * (tau + tm)
        return np.fft.rfft(h, n) * np.exp(-2j * np.pi * f * tau / self.fs)


_sets: dict[tuple[str, int], HrtfSet] = {}


def hrtf_set(hid: str, fs: int) -> HrtfSet:
    key = (hid, fs)
    if key not in _sets:
        spec = next(h for h in HRTFS if h["id"] == hid)
        az, el, ir = _load_mit(fs) if spec["src"] == "mit" else _load_sadie(spec["src"], fs)
        _sets[key] = HrtfSet(az, el, ir, fs, spec.get("sym", False))
    return _sets[key]


def hrtf(vec: Arr, f: Arr, ear: int) -> Arr:
    """Measured HRTF of the active set for one ear on the rfft grid f
    (ear 0 = left). Falls back to the structural model if data are missing."""
    if not os.path.isdir(HRTF_DIR):
        return hrtf_model(vec, f, ear)
    fs = round(2 * float(f[-1]))
    vec = vec / np.linalg.norm(vec)
    az = np.degrees(np.arctan2(vec[1], vec[0]))          # + = left
    el = np.degrees(np.arcsin(np.clip(vec[2], -1, 1)))
    return hrtf_set(ACTIVE["id"], fs).spectrum(az, el, ear, f)


def velvet(f: Arr, rng: np.random.Generator, length_s: float = 0.006, density: int = 2200) -> Arr:
    """Short velvet-noise decorrelator, unit energy."""
    n = max(4, int(length_s * density))
    t = np.sort(rng.uniform(0, length_s, n))
    a = np.asarray(rng.choice([-1.0, 1.0], n), dtype=float) * np.exp(-t / (length_s * 0.6))
    a /= np.sqrt(np.sum(a * a))
    w = 2 * np.pi * f
    return (a[None, :] * np.exp(-1j * w[:, None] * t[None, :])).sum(axis=1)


def smooth_oct(f: Arr, p: Arr, frac: float = 1 / 3) -> Arr:
    """Fractional-octave smoothing of a power spectrum on a linear grid."""
    cs = np.concatenate([[0.0], np.cumsum(p)])
    lo = np.searchsorted(f, f * 2 ** (-frac / 2))
    hi = np.searchsorted(f, f * 2 ** (frac / 2), side="right")
    hi = np.maximum(hi, lo + 1)
    return (cs[hi] - cs[lo]) / (hi - lo)


def min_phase(mag: Arr, n: int) -> Arr:
    """Minimum-phase spectrum (rfft grid) from a magnitude response."""
    logm = np.log(np.maximum(mag, 1e-6))
    cep = np.fft.irfft(logm, n)
    fold = np.zeros(n)
    fold[0] = 1.0
    fold[1:n // 2] = 2.0
    fold[n // 2] = 1.0
    return np.exp(np.fft.rfft(cep * fold))


# --------------------------------------------------------------------------
# building blocks
# --------------------------------------------------------------------------
def image_sources(p: Profile, src: Arr, listener: Arr, f: Arr, rng: np.random.Generator,
                  t0: float, yaw: float = 0.0) -> tuple[list[Arr], float]:
    """Early reflections (both ears) of one source, excluding the direct path."""
    Lx, Ly, Lz = p["room"]
    lst = np.array(listener)
    s = np.array(src)
    d_direct = np.linalg.norm(s - lst)
    w = 2 * np.pi * f
    beta_w = np.sqrt(1 - np.clip(interp_oct(p["wall_alpha"], f), 0, 0.99))
    beta_f = np.sqrt(1 - np.clip(interp_oct(p["floor_alpha"], f), 0, 0.99))
    beta_c = np.sqrt(1 - np.clip(interp_oct(p["ceil_alpha"], f), 0, 0.99))
    air_db_per_m = 0.0035 * (f / 1000.0) ** 1.7
    t_mix = max(0.025, float(np.sqrt(Lx * Ly * Lz)) / 1000.0)
    t_end = t_mix * 2.2

    out = [np.zeros_like(f, dtype=complex), np.zeros_like(f, dtype=complex)]
    N = p["order"]

    def axis(n: int, s_: float, L: float) -> tuple[float, int, int]:
        x = n * L + s_ if n % 2 == 0 else (n + 1) * L - s_
        if n > 0:
            hi_, lo_ = (n + 1) // 2, n // 2
        else:
            m = -n
            lo_, hi_ = (m + 1) // 2, m // 2
        return x, lo_, hi_

    for nx in range(-N, N + 1):
        for ny in range(-N, N + 1):
            for nz in range(-N, N + 1):
                order = abs(nx) + abs(ny) + abs(nz)
                if order == 0 or order > N:
                    continue
                x, xl, xh = axis(nx, s[0], Lx)
                y, yl, yh = axis(ny, s[1], Ly)
                z, zl, zh = axis(nz, s[2], Lz)
                img = np.array([x, y, z])
                if order >= 2:
                    img = img + rng.normal(0, 0.04 * order, 3)
                v = img - lst
                d = np.linalg.norm(v)
                t = d / C
                if t - t0 > t_end:
                    continue
                g = d_direct / d
                g *= (1 - p["scatter"]) ** (order * 0.5)
                # gentle fade into the late tail
                g *= 0.5 * (1 + np.cos(np.pi * np.clip((t - t0 - t_mix) / (t_end - t_mix), 0, 1)))
                mag = (beta_w ** (xl + xh + yl + yh)) * (beta_f ** zl) * (beta_c ** zh)
                mag = mag * 10 ** (-air_db_per_m * d / 20) * hp_mag(f, 110.0)
                ph = np.exp(-1j * w * (t - t0))
                for ear in (0, 1):
                    out[ear] += g * mag * hrtf(head(v / d, yaw), f, ear) * ph
    return out, t_mix


def diffuse_tail(p: Profile, n: int, fs: int, f: Arr, rng: np.random.Generator,
                 t_start: float, t_mix: float) -> list[Arr]:
    """Binaural late reverberation with per-octave decay and diffuse coherence."""
    t = np.arange(n) / fs
    rt = np.asarray(p["rt60"], float)
    # complementary raised-cosine band windows in log2 frequency
    lf = np.log2(np.maximum(f, 1.0))
    centers = np.log2(OCT)
    W: list[Arr] = []
    for i, c_ in enumerate(centers):
        x = (lf - c_)
        wnd = np.where(np.abs(x) < 1, 0.5 * (1 + np.cos(np.pi * x)), 0.0)
        if i == 0:
            wnd = np.where(lf < c_, 1.0, wnd)
        if i == len(centers) - 1:
            wnd = np.where(lf > c_, 1.0, wnd)
        W.append(wnd)

    noise = [np.fft.rfft(rng.standard_normal(n)) for _ in range(3)]
    ramp = np.clip((t - t_start) / max(t_mix - t_start, 1e-3), 0, 1)
    onset = np.sin(0.5 * np.pi * ramp) ** 2
    out = [np.zeros(n), np.zeros(n)]
    for i, wnd in enumerate(W):
        fc = OCT[i]
        x = 2 * np.pi * fc * 0.22 / C
        gamma = abs(np.sin(x) / x) if x > 0 else 1.0
        a = np.sqrt((1 + gamma) / 2)
        b = np.sqrt((1 - gamma) / 2)
        env = np.exp(-6.91 * np.maximum(t - t_start, 0) / rt[i]) * onset
        cb = np.fft.irfft(noise[0] * wnd, n) * env
        ub = np.fft.irfft(noise[1] * wnd, n) * env
        out[0] += a * cb + b * ub
        out[1] += a * cb - b * ub
    spec = [np.fft.rfft(o) * hp_mag(f, p["tail_hp"]) * lp_mag(f, 15000.0) for o in out]
    return spec


YAWS: list[int] = list(range(-90, 91, 5))    # head orientations rendered ahead of time (5 deg grid)
NEAR_S = 0.08                     # length of the orientation-dependent part (energy beyond 60 ms < -70 dB)


def head(vec: Arr, yaw: float) -> Arr:
    """World direction -> head-relative direction for a head turned `yaw` deg (+ = left)."""
    a = np.radians(-yaw)
    c, s_ = np.cos(a), np.sin(a)
    return np.array([c * vec[0] - s_ * vec[1], s_ * vec[0] + c * vec[1], vec[2]])


def geometry(p: Profile, f: Arr, fs: int, yaw: float) -> tuple[Pair, Pair, list[Speaker], float]:
    """Direct sound + early reflections + envelopment for one head orientation.
    Uses a fixed random seed so every orientation shares the same room."""
    rng = np.random.default_rng(sum(map(ord, p["id"])) * 1009 + 17)
    w = 2 * np.pi * f
    lst = np.array(p["listener"])
    r = p["front_r"]
    t0 = r / C - 0.0015          # direct sound arrives ~1.5 ms into the IR
    D: Pair = [[np.zeros_like(f, dtype=complex) for _ in range(2)] for _ in range(2)]
    S: Pair = [[np.zeros_like(f, dtype=complex) for _ in range(2)] for _ in range(2)]
    t_mix = 0.03
    for i, sgn in ((0, 1.0), (1, -1.0)):
        v = unit(sgn * p["front_az"], 0.0)
        ph = np.exp(-1j * w * (r / C - t0))
        for ear in (0, 1):
            D[i][ear] = hrtf(head(v, yaw), f, ear) * ph
        refl, t_mix = image_sources(p, lst + r * v, lst, f, rng, t0, yaw)
        for ear in (0, 1):
            S[i][ear] += refl[ear]

    layout: list[Speaker] = [{"role": "front", "az": p["front_az"], "el": 0.0, "gain": 1.0},
                             {"role": "front", "az": -p["front_az"], "el": 0.0, "gain": 1.0}]
    for (name, az, el, g, dly, k, hpf, lpf) in p["env"]:
        for side, sgn in ((0, 1.0), (1, -1.0)):
            v = unit(sgn * az, el)
            dec = velvet(f, rng)
            shape = hp_mag(f, hpf, 2) * lp_mag(f, lpf)
            ph = np.exp(-1j * w * (r / C + dly / 1000.0 - t0))
            base = [hrtf(head(v, yaw), f, ear) * dec * shape * ph * g for ear in (0, 1)]
            # speaker on side `side` is fed by (own - k * other)
            for ear in (0, 1):
                S[side][ear] += base[ear]
                S[1 - side][ear] -= k * base[ear]
            layout.append({"role": name, "az": sgn * az, "el": el, "gain": g})
    return D, S, layout, t_mix


def pw(x: Arr, y: Arr) -> Arr:
    return 0.5 * (np.abs(x) ** 2 + np.abs(y) ** 2)


def avg_pow(X: Pair) -> Arr:
    cen = pw(X[0][0] + X[1][0], X[0][1] + X[1][1]) / 2
    wid = 0.5 * (pw(X[0][0], X[0][1]) + pw(X[1][0], X[1][1]))
    return 0.5 * (cen + wid)


def add(X: Pair, Y: Pair) -> Pair:
    return [[X[i][e] + Y[i][e] for e in (0, 1)] for i in (0, 1)]


def scale(X: Pair, H: Arr) -> Pair:
    return [[X[i][e] * H for e in (0, 1)] for i in (0, 1)]


def build(p: Profile, fs: int) -> tuple[Arr, Arr, list[Speaker], dict[str, float], int, float]:
    rt_max = max(p["rt60"])
    length = int(fs * (rt_max * 1.05 + 0.12))
    n = 1 << int(np.ceil(np.log2(length + fs * 0.2)))
    f = np.fft.rfftfreq(n, 1 / fs)
    lst = np.array(p["listener"])

    # ---- reference orientation (facing the stage) ------------------------
    D0, N0, layout, t_mix = geometry(p, f, fs, 0.0)

    # ---- late tail: diffuse, therefore shared by every head orientation ---
    rng_t = np.random.default_rng(sum(map(ord, p["id"])) * 1009 + 18)
    Lx, Ly, Lz = p["room"]
    first_refl = 2 * min(lst[0], Lx - lst[0], lst[1], Ly - lst[1], lst[2], Lz - lst[2]) / C
    t_start = max(0.004, first_refl * 0.8)
    e_direct = np.mean([np.sum(np.abs(D0[i][0]) ** 2 + np.abs(D0[i][1]) ** 2) for i in (0, 1)])
    T: Pair = []
    for _ in (0, 1):
        tail = diffuse_tail(p, n, fs, f, rng_t, t_start, t_mix)
        e_tail = np.sum(np.abs(tail[0]) ** 2 + np.abs(tail[1]) ** 2)
        g = np.sqrt(e_direct * 10 ** (-p["drr_db"] / 10) / e_tail)
        T.append([tail[0] * g, tail[1] * g])

    # ---- neutrality EQ: M/S shuffler (designed at the reference orientation)
    # M' = EQ_M * M,  S' = EQ_S * S  makes centre content flat (|Hi+Hc| -> 1)
    # and the summed two-ear energy of wide content flat (|Hi-Hc| -> 1),
    # removing the phantom-centre comb of plain speaker virtualisation.
    # The same static EQ is used for every head orientation, so turning the
    # head changes only the directional cues, never the overall timbre.
    p_mid = smooth_oct(f, pw(D0[0][0] + D0[1][0], D0[0][1] + D0[1][1]) / 4, 1 / 6)
    p_sid = smooth_oct(f, pw(D0[0][0] - D0[1][0], D0[0][1] - D0[1][1]) / 4, 1 / 6)
    eq_m = np.clip(0.5 / np.sqrt(np.maximum(p_mid, 1e-12)), 10 ** (-10 / 20), 10 ** (10 / 20))
    eq_s = np.clip(0.5 / np.sqrt(np.maximum(p_sid, 1e-12)), 10 ** (-10 / 20), 10 ** (14 / 20))
    EQ_M, EQ_S = min_phase(eq_m, n), min_phase(eq_s, n)

    def shuffle(X: Pair) -> Pair:
        m = [(X[0][ear] + X[1][ear]) * EQ_M for ear in (0, 1)]
        sd = [(X[0][ear] - X[1][ear]) * EQ_S for ear in (0, 1)]
        return [[0.5 * (m[ear] + sd[ear]) for ear in (0, 1)],
                [0.5 * (m[ear] - sd[ear]) for ear in (0, 1)]]

    D0s, N0s, Ts = shuffle(D0), shuffle(N0), shuffle(T)

    # ---- bass bypass: below BASS_FC the original stereo goes straight to the
    # ears (L -> left, R -> right, no crossfeed, no room), above it the space.
    # Direction cannot be heard down there, and leaving it untouched keeps
    # the bass exactly as mastered: full level for one-sided low end, no room
    # modes smearing kick and bass. The bypass is delayed by the low-frequency
    # delay of the direct sound so both bands meet in phase (LR4: all-pass sum).
    LP4, HP4 = lr4(f, BASS_FC)
    w = 2 * np.pi * np.maximum(f, 1e-9)
    # bypass delay: the (causal) delay that makes the two bands rejoin
    # flattest for centre content, searched on a quarter-sample grid
    xb = (f >= 30) & (f <= 250)
    mids = [D0s[0][e][xb] + D0s[1][e][xb] for e in (0, 1)]
    ref_db = [20 * np.log10(np.abs(m)) for m in mids]       # magnitude without the split

    def ripple(d: float) -> float:
        byp = LP4[xb] * np.exp(-1j * w[xb] * d)
        return float(sum(np.mean((20 * np.log10(np.abs(byp + HP4[xb] * m) + 1e-12) - r) ** 2)
                         for m, r in zip(mids, ref_db, strict=True)))
    grid = np.arange(0, 0.010, 0.25 / fs)
    d_bass = float(grid[np.argmin([ripple(d) for d in grid])])
    BYPASS = LP4 * np.exp(-1j * w * d_bass)

    def split(X: Pair, direct: bool) -> Pair:
        out = [[X[i][e] * HP4 for e in (0, 1)] for i in (0, 1)]
        if direct:
            out[0][0] = out[0][0] + BYPASS
            out[1][1] = out[1][1] + BYPASS
        return out

    D0s, N0s, Ts = split(D0s, True), split(N0s, False), split(Ts, False)

    # ---- spectral balance of the space + wet/dry ratio (reference orientation)
    shape = hp_mag(f, 130.0, 4) ** 2 * 10 ** (shelf_db(f, 6000.0, -2.5) / 10)
    S0 = add(N0s, Ts)
    g_sp = np.sqrt(smooth_oct(f, avg_pow(D0s) * shape, 1.0) /
                   np.maximum(smooth_oct(f, avg_pow(S0), 1.0), 1e-12))
    ref = np.median(g_sp[(f > 300) & (f < 3000)])
    g_sp = np.clip(g_sp / ref, 10 ** (-30 / 20), 10 ** (9 / 20))
    G_SP = min_phase(g_sp, n)
    band = (f > 100) & (f < 8000)
    e_d = np.mean(sum(np.abs(D0s[i][e][band]) ** 2 for i in (0, 1) for e in (0, 1)))
    e_s = np.mean(sum(np.abs(S0[i][e][band] * G_SP[band]) ** 2 for i in (0, 1) for e in (0, 1)))
    SP = G_SP * np.sqrt(e_d * 10 ** (p["space_db"] / 10) / e_s)

    # ---- to time domain -----------------------------------------------------
    near_len = int(NEAR_S * fs)

    def td(X: Pair, L: int, fade_s: float) -> list[Arr]:
        fade = np.ones(L)
        nf = int(fade_s * fs)
        fade[-nf:] = 0.5 * (1 + np.cos(np.linspace(0, np.pi, nf)))
        return [(np.fft.irfft(X[i][e], n)[:L] * fade).astype(np.float32) for i in (0, 1) for e in (0, 1)]

    tail_ch = td(scale(Ts, SP), length, 0.08)
    near_ch: list[Arr] = []
    trunc = 0.0
    for yaw in YAWS:
        if yaw == 0:
            Dy, Ny = D0s, N0s
        else:
            Dy, Ny, _, _ = geometry(p, f, fs, float(yaw))
            Dy, Ny = split(shuffle(Dy), True), split(shuffle(Ny), False)
        Ny = scale(Ny, SP)
        for comp in (Dy, Ny):
            full = [np.fft.irfft(comp[i][e], n) for i in (0, 1) for e in (0, 1)]
            trunc = max(trunc, max(float(np.sum(x[near_len:] ** 2) / np.sum(x ** 2)) for x in full))
        near_ch += td(Dy, near_len, 0.02) + td(Ny, near_len, 0.02)

    # ---- static loudness data at the reference orientation ------------------
    i0 = YAWS.index(0) * 8

    def spec(x: Arr) -> Arr:
        return np.fft.rfft(x.astype(float), n)

    Dt = [[spec(near_ch[i0 + i * 2 + e]) for e in (0, 1)] for i in (0, 1)]
    St = [[spec(near_ch[i0 + 4 + i * 2 + e]) + spec(tail_ch[i * 2 + e]) for e in (0, 1)] for i in (0, 1)]

    def energies(Dc: Pair, Sc: Pair, a: float) -> float:
        cen = 0.5 * (np.abs(Dc[0][0] + Dc[1][0] + a * (Sc[0][0] + Sc[1][0])) ** 2
                     + np.abs(Dc[0][1] + Dc[1][1] + a * (Sc[0][1] + Sc[1][1])) ** 2)
        sid = np.asarray(0.5 * sum(np.abs(Dc[i][e] + a * Sc[i][e]) ** 2 for i in (0, 1) for e in (0, 1)))
        return float(np.mean(0.5 * cen[band] + 0.5 * sid[band]))

    one, zero = np.ones_like(f), np.zeros_like(f)
    ref_e = energies([[one, zero], [zero, one]], [[zero, zero], [zero, zero]], 0.0)
    loud = {f"{a:.2f}": energies(Dt, St, float(a)) / ref_e for a in np.linspace(0, 1.5, 7)}

    return (np.stack(near_ch, axis=1), np.stack(tail_ch, axis=1), layout, loud,
            length, float(10 * np.log10(max(trunc, 1e-30))))


def write_wav_f32(path: str, data: Arr, fs: int) -> None:
    """IEEE-float WAV (format 3), interleaved."""
    data = np.ascontiguousarray(data, dtype="<f4")
    nch = data.shape[1]
    raw = data.tobytes()
    with open(path, "wb") as fh:
        fh.write(b"RIFF")
        fh.write(struct.pack("<I", 4 + 26 + 12 + 8 + len(raw)))
        fh.write(b"WAVE")
        fh.write(b"fmt ")
        fh.write(struct.pack("<IHHIIHHH", 18, 3, nch, fs, fs * nch * 4, nch * 4, 32, 0))
        fh.write(b"fact")
        fh.write(struct.pack("<II", 4, data.shape[0]))
        fh.write(b"data")
        fh.write(struct.pack("<I", len(raw)))
        fh.write(raw)


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    for old in os.listdir(OUT):
        if old.endswith(".wav"):
            os.remove(os.path.join(OUT, old))
    p = PROFILE
    entries: list[dict[str, Any]] = []
    manifest: dict[str, Any] = {
        "version": 4, "id": p["id"], "yaws": YAWS,
        "near_channels": "per yaw: direct.LL, direct.LR, direct.RL, direct.RR, "
                         "early.LL, early.LR, early.RL, early.RR",
        "tail_channels": "tail.LL, tail.LR, tail.RL, tail.RR",
        "room": list(p["room"]), "listener": list(p["listener"]), "rt60_1k": p["rt60"][4],
        "default_hrtf": HRTFS[0]["id"], "hrtfs": entries}
    for h in HRTFS:
        ACTIVE["id"] = h["id"]
        files: dict[str, dict[str, str]] = {}
        loudness: dict[str, dict[str, float]] = {}
        entry: dict[str, Any] = {"id": h["id"], "label": h["label"], "note": h["note"],
                                 "files": files, "loudness": loudness}
        for fs in RATES:
            near, tail, layout, loud, length, trunc_db = build(p, fs)
            fn_n, fn_t = f"{p['id']}-{h['id']}_near_{fs}.wav", f"{p['id']}-{h['id']}_tail_{fs}.wav"
            write_wav_f32(os.path.join(OUT, fn_n), near, fs)
            write_wav_f32(os.path.join(OUT, fn_t), tail, fs)
            files[str(fs)] = {"near": fn_n, "tail": fn_t}
            loudness[str(fs)] = loud
            manifest["layout"] = layout
            manifest["length_s"] = round(length / fs, 3)
            print(f"{h['id']:6s} {fs}: near {near.shape} tail {tail.shape}"
                  f"  truncation loss {trunc_db:.0f} dB  loud(1.0) {loud['1.00']:.3f}", flush=True)
        entries.append(entry)
    # the default set also at the top level (older readers, tests)
    manifest["files"] = entries[0]["files"]
    manifest["loudness"] = entries[0]["loudness"]
    with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    print("manifest written")


if __name__ == "__main__":
    main()
