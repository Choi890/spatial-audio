"""
Offline spatial-profile builder.

Renders, once and ahead of time, a set of "true-stereo" binaural room
impulse responses (BRIRs).  At playback the browser only convolves the
song with these pre-made responses - the music itself is never analysed.

Signal model (all linear & time-invariant, so it folds into 4 IRs/component):

    stereo in (L, R)
      -> virtual front pair at +-30..35 deg  (structural HRTF: ITD, head shadow,
                                             pinna echoes, torso reflection)
      -> image-source early reflections of that pair in a shoebox room
      -> static upmix to side / rear / height "envelopment" speakers
         (L - kR matrix, delayed, velvet-noise decorrelated)
      -> binaural diffuse late tail (per-octave RT60, diffuse-field coherence)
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

import numpy as np

C = 343.0          # speed of sound, m/s
HEAD_A = 0.0875    # head radius, m
OCT = np.array([63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000], float)
RATES = (44100, 48000)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "web", "profiles")

# --------------------------------------------------------------------------
# the one spatial profile
#   a medium, well-diffused room (~12 x 9.5 x 5.5 m) with the listener in the
#   middle of the mix: a stable front stage, lateral / rear / overhead
#   envelopment, and a short, smooth decay that never smears the music.
# --------------------------------------------------------------------------
PROFILE = dict(
    id="spatial", space_db=-4.0,
    room=(12.0, 9.5, 5.5), listener=(5.6, 4.75, 1.25),
    front_az=32.0, front_r=2.0,
    wall_alpha=[0.12, 0.16, 0.22, 0.28, 0.32, 0.35, 0.38, 0.42, 0.48],
    floor_alpha=[0.06, 0.10, 0.16, 0.25, 0.32, 0.36, 0.38, 0.40, 0.44],
    ceil_alpha=[0.18, 0.28, 0.38, 0.42, 0.44, 0.44, 0.45, 0.47, 0.50],
    rt60=[0.9, 0.86, 0.82, 0.78, 0.74, 0.68, 0.58, 0.45, 0.32],
    drr_db=4.0, order=3, scatter=0.35, tail_hp=110.0,
    env=[  # name, az, el, gain, delay ms, k, hp Hz, lp Hz
        ("side", 95.0, 5.0, 0.30, 11.0, 0.55, 180.0, 14000.0),
        ("rear", 145.0, 0.0, 0.20, 19.0, 0.55, 200.0, 9000.0),
        ("top", 50.0, 50.0, 0.18, 7.0, 0.25, 900.0, 16000.0),
    ],
)


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def unit(az_deg, el_deg):
    az, el = np.radians(az_deg), np.radians(el_deg)
    return np.array([np.cos(el) * np.cos(az), np.cos(el) * np.sin(az), np.sin(el)])


def interp_oct(values, f):
    """log-frequency interpolation of octave-band values onto f."""
    lf = np.log2(np.maximum(f, 1.0))
    return np.interp(lf, np.log2(OCT), np.asarray(values, float))


def bell_db(f, fc, gain_db, q):
    """smooth log-frequency bell, in dB."""
    x = np.log2(np.maximum(f, 1.0) / fc) * q * 1.6
    return gain_db * np.exp(-0.5 * x * x)


def shelf_db(f, fc, gain_db, high=True):
    x = np.log2(np.maximum(f, 1.0) / fc) * 2.5
    s = 0.5 * (1.0 + np.tanh(x))
    return gain_db * (s if high else 1.0 - s)


def hp_mag(f, fc, order=1):
    r = (f / fc) ** 2
    return (r / (1.0 + r)) ** (0.5 * order)


def lp_mag(f, fc, order=1):
    r = (f / fc) ** 2
    return (1.0 / (1.0 + r)) ** (0.5 * order)


EARS = {0: np.array([0.0, 1.0, 0.0]), 1: np.array([0.0, -1.0, 0.0])}  # 0=left, 1=right


def hrtf_model(vec, f, ear):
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


# ---- measured HRTF: MIT KEMAR (Gardner & Martin, 1994), compact set --------
KEMAR_DIR = os.path.join(ROOT, "tools", "hrtf", "kemar_compact")
_kemar_cache = {}


def _kemar_table(fs):
    """{elev: (az_array, hrirs[n_az, 2, taps])} resampled to fs, ch0 = left ear."""
    if fs in _kemar_cache:
        return _kemar_cache[fs]
    from scipy.io import wavfile
    from scipy.signal import resample_poly
    from fractions import Fraction
    table = {}
    for d in os.listdir(KEMAR_DIR):
        el = int(d[4:])
        azs, irs = [], []
        for fn in sorted(os.listdir(os.path.join(KEMAR_DIR, d))):
            az = int(fn.split("e")[1][:3])
            r, h = wavfile.read(os.path.join(KEMAR_DIR, d, fn))
            h = h.astype(float) / 32768.0
            if fs != r:
                q = Fraction(fs, r).limit_denominator(1000)
                h = resample_poly(h, q.numerator, q.denominator, axis=0)
            azs.append(az)
            irs.append(h.T)
        order = np.argsort(azs)
        table[el] = (np.array(azs)[order], np.array(irs)[order])
    _kemar_cache[fs] = table
    return table


def hrtf(vec, f, ear):
    """Measured KEMAR HRTF (nearest direction) for one ear on the rfft grid f.
    Falls back to the structural model if the data set is missing."""
    if not os.path.isdir(KEMAR_DIR):
        return hrtf_model(vec, f, ear)
    n = 2 * (len(f) - 1)
    fs = int(round(2 * f[-1]))
    vec = vec / np.linalg.norm(vec)
    az = np.degrees(np.arctan2(vec[1], vec[0]))          # + = left
    el = np.degrees(np.arcsin(np.clip(vec[2], -1, 1)))
    table = _kemar_table(fs)
    els = np.array(sorted(table))
    e = int(els[np.argmin(np.abs(els - el))])
    azs, irs = table[e]
    k_az = -az                                           # KEMAR: clockwise, + = right
    mirror = k_az < 0
    a = abs(k_az)
    i = int(np.argmin(np.abs(azs - a)))
    h = irs[i][(1 - ear) if mirror else ear]
    return np.fft.rfft(h, n)


def velvet(f, rng, length_s=0.006, density=2200):
    """Short velvet-noise decorrelator, unit energy."""
    n = max(4, int(length_s * density))
    t = np.sort(rng.uniform(0, length_s, n))
    a = rng.choice([-1.0, 1.0], n) * np.exp(-t / (length_s * 0.6))
    a /= np.sqrt(np.sum(a * a))
    w = 2 * np.pi * f
    return (a[None, :] * np.exp(-1j * w[:, None] * t[None, :])).sum(axis=1)


def smooth_oct(f, p, frac=1 / 3):
    """Fractional-octave smoothing of a power spectrum on a linear grid."""
    cs = np.concatenate([[0.0], np.cumsum(p)])
    lo = np.searchsorted(f, f * 2 ** (-frac / 2))
    hi = np.searchsorted(f, f * 2 ** (frac / 2), side="right")
    hi = np.maximum(hi, lo + 1)
    return (cs[hi] - cs[lo]) / (hi - lo)


def min_phase(mag, n):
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
def image_sources(p, src, listener, f, rng, t0, yaw=0.0):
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
    t_mix = max(0.025, np.sqrt(Lx * Ly * Lz) / 1000.0)
    t_end = t_mix * 2.2

    out = [np.zeros_like(f, dtype=complex), np.zeros_like(f, dtype=complex)]
    N = p["order"]

    def axis(n, s_, L):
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


def diffuse_tail(p, n, fs, f, rng, t_start, t_mix):
    """Binaural late reverberation with per-octave decay and diffuse coherence."""
    t = np.arange(n) / fs
    rt = np.asarray(p["rt60"], float)
    # complementary raised-cosine band windows in log2 frequency
    lf = np.log2(np.maximum(f, 1.0))
    centers = np.log2(OCT)
    W = []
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


YAWS = list(range(-90, 91, 5))    # head orientations rendered ahead of time (5 deg grid)
NEAR_S = 0.08                     # length of the orientation-dependent part (energy beyond 60 ms < -70 dB)


def head(vec, yaw):
    """World direction -> head-relative direction for a head turned `yaw` deg (+ = left)."""
    a = np.radians(-yaw)
    c, s_ = np.cos(a), np.sin(a)
    return np.array([c * vec[0] - s_ * vec[1], s_ * vec[0] + c * vec[1], vec[2]])


def geometry(p, f, fs, yaw):
    """Direct sound + early reflections + envelopment for one head orientation.
    Uses a fixed random seed so every orientation shares the same room."""
    rng = np.random.default_rng(sum(map(ord, p["id"])) * 1009 + 17)
    w = 2 * np.pi * f
    lst = np.array(p["listener"])
    r = p["front_r"]
    t0 = r / C - 0.0015          # direct sound arrives ~1.5 ms into the IR
    D = [[None, None], [None, None]]          # D[input][ear], input 0=L 1=R
    S = [[np.zeros_like(f, dtype=complex) for _ in range(2)] for _ in range(2)]
    t_mix = 0.03
    for i, sgn in ((0, 1.0), (1, -1.0)):
        v = unit(sgn * p["front_az"], 0.0)
        ph = np.exp(-1j * w * (r / C - t0))
        for ear in (0, 1):
            D[i][ear] = hrtf(head(v, yaw), f, ear) * ph
        refl, t_mix = image_sources(p, lst + r * v, lst, f, rng, t0, yaw)
        for ear in (0, 1):
            S[i][ear] += refl[ear]

    layout = [dict(role="front", az=p["front_az"], el=0.0, gain=1.0),
              dict(role="front", az=-p["front_az"], el=0.0, gain=1.0)]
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
            layout.append(dict(role=name, az=sgn * az, el=el, gain=g))
    return D, S, layout, t_mix


def pw(x, y):
    return 0.5 * (np.abs(x) ** 2 + np.abs(y) ** 2)


def avg_pow(X):
    cen = pw(X[0][0] + X[1][0], X[0][1] + X[1][1]) / 2
    wid = 0.5 * (pw(X[0][0], X[0][1]) + pw(X[1][0], X[1][1]))
    return 0.5 * (cen + wid)


def add(X, Y):
    return [[X[i][e] + Y[i][e] for e in (0, 1)] for i in (0, 1)]


def scale(X, H):
    return [[X[i][e] * H for e in (0, 1)] for i in (0, 1)]


def build(p, fs):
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
    T = [[None, None], [None, None]]
    for i in (0, 1):
        tail = diffuse_tail(p, n, fs, f, rng_t, t_start, t_mix)
        e_tail = np.sum(np.abs(tail[0]) ** 2 + np.abs(tail[1]) ** 2)
        g = np.sqrt(e_direct * 10 ** (-p["drr_db"] / 10) / e_tail)
        T[i] = [tail[0] * g, tail[1] * g]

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

    def shuffle(X):
        out = [[None, None], [None, None]]
        for ear in (0, 1):
            m = (X[0][ear] + X[1][ear]) * EQ_M
            sd = (X[0][ear] - X[1][ear]) * EQ_S
            out[0][ear] = 0.5 * (m + sd)
            out[1][ear] = 0.5 * (m - sd)
        return out

    D0s, N0s, Ts = shuffle(D0), shuffle(N0), shuffle(T)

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

    def td(X, L, fade_s):
        fade = np.ones(L)
        nf = int(fade_s * fs)
        fade[-nf:] = 0.5 * (1 + np.cos(np.linspace(0, np.pi, nf)))
        return [(np.fft.irfft(X[i][e], n)[:L] * fade).astype(np.float32) for i in (0, 1) for e in (0, 1)]

    tail_ch = td(scale(Ts, SP), length, 0.08)
    near_ch, trunc = [], 0.0
    for yaw in YAWS:
        if yaw == 0:
            Dy, Ny = D0s, N0s
        else:
            Dy, Ny, _, _ = geometry(p, f, fs, float(yaw))
            Dy, Ny = shuffle(Dy), shuffle(Ny)
        Ny = scale(Ny, SP)
        for comp in (Dy, Ny):
            full = [np.fft.irfft(comp[i][e], n) for i in (0, 1) for e in (0, 1)]
            trunc = max(trunc, max(np.sum(x[near_len:] ** 2) / np.sum(x ** 2) for x in full))
        near_ch += td(Dy, near_len, 0.02) + td(Ny, near_len, 0.02)

    # ---- static loudness data at the reference orientation ------------------
    i0 = YAWS.index(0) * 8

    def spec(x):
        return np.fft.rfft(x.astype(float), n)

    Dt = [[spec(near_ch[i0 + i * 2 + e]) for e in (0, 1)] for i in (0, 1)]
    St = [[spec(near_ch[i0 + 4 + i * 2 + e]) + spec(tail_ch[i * 2 + e]) for e in (0, 1)] for i in (0, 1)]

    def energies(Dc, Sc, a):
        cen = 0.5 * (np.abs(Dc[0][0] + Dc[1][0] + a * (Sc[0][0] + Sc[1][0])) ** 2
                     + np.abs(Dc[0][1] + Dc[1][1] + a * (Sc[0][1] + Sc[1][1])) ** 2)
        sid = 0.5 * sum(np.abs(Dc[i][e] + a * Sc[i][e]) ** 2 for i in (0, 1) for e in (0, 1))
        return float(np.mean(0.5 * cen[band] + 0.5 * sid[band]))

    one, zero = np.ones_like(f), np.zeros_like(f)
    ref_e = energies([[one, zero], [zero, one]], [[zero, zero], [zero, zero]], 0.0)
    loud = {f"{a:.2f}": energies(Dt, St, a) / ref_e for a in np.linspace(0, 1.5, 7)}

    return (np.stack(near_ch, axis=1), np.stack(tail_ch, axis=1), layout, loud,
            length, 10 * np.log10(max(trunc, 1e-30)))


def write_wav_f32(path, data, fs):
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


def main():
    os.makedirs(OUT, exist_ok=True)
    for old in os.listdir(OUT):
        if old.endswith(".wav"):
            os.remove(os.path.join(OUT, old))
    p = PROFILE
    manifest = dict(
        version=3, id=p["id"], yaws=YAWS,
        near_channels="per yaw: direct.LL, direct.LR, direct.RL, direct.RR, early.LL, early.LR, early.RL, early.RR",
        tail_channels="tail.LL, tail.LR, tail.RL, tail.RR",
        room=list(p["room"]), listener=list(p["listener"]), rt60_1k=p["rt60"][4],
        files={}, loudness={})
    for fs in RATES:
        near, tail, layout, loud, length, trunc_db = build(p, fs)
        fn_n, fn_t = f"{p['id']}_near_{fs}.wav", f"{p['id']}_tail_{fs}.wav"
        write_wav_f32(os.path.join(OUT, fn_n), near, fs)
        write_wav_f32(os.path.join(OUT, fn_t), tail, fs)
        manifest["files"][str(fs)] = dict(near=fn_n, tail=fn_t)
        manifest["loudness"][str(fs)] = loud
        manifest["layout"] = layout
        manifest["length_s"] = round(length / fs, 3)
        print(f"{fs}: near {near.shape} tail {tail.shape}  truncation loss {trunc_db:.0f} dB"
              f"  loud(1.0) {loud['1.00']:.3f}")
    with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    print("manifest written")


if __name__ == "__main__":
    main()
