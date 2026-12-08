"""
Offline builder of the film (video) spatial profile.

A film soundtrack is a multichannel mix made for a room of loudspeakers, so it
is rendered the way it was meant to be heard: each channel plays from its own
virtual loudspeaker in a treated home-cinema room, binaurally, for headphones
(the approach of Apple's spatial audio for 5.1 / 7.1 / Atmos films and of the
Dolby Atmos headphone renderer).

    layout     7.1.4 bed after ITU-R BS.2051 / Dolby home layouts:
               L/R +-30, C 0, side surrounds +-90, rear surrounds +-135,
               top front +-45 / 45 deg up, top rear +-135 / 45 deg up.
               5.1 surrounds (+-110, ITU-R BS.775) are panned between the
               side and rear pairs by the player.
    distance   per loudspeaker, like Dolby's binaural Near / Mid / Far:
               the screen channels are "near" (little room, dialogue stays
               dry and clear), surrounds "mid", heights "far" (more room).
    room       ~7 x 5.2 x 2.9 m, acoustically treated (RT60 ~0.3 s at 1 kHz),
               image-source early reflections up to 3rd order + a diffuse
               binaural tail shared by all loudspeakers.
    timbre     one static minimum-phase EQ makes the screen channels (C, and
               L/R) flat in their summed two-ear power: dialogue and music
               keep their timbre; surrounds and heights keep the colour that
               tells the ear where they are.
    level      every loudspeaker's total (direct + room) two-ear energy is
               1 in 200 Hz - 4 kHz, so the binaural mix is as loud as the
               original channels.
    head       pre-rendered for head orientations -45..+45 deg (5 deg grid):
               with head tracking the sound stays anchored to the screen.

Output (48 kHz only; the film player runs its audio context at 48 kHz):
    web/profiles/cinema/cinema-<hrtf>_near_48000.wav
        per yaw: for each loudspeaker in SPEAKERS order: ear L, ear R
    web/profiles/cinema/cinema-<hrtf>_tail_48000.wav   tail, ear L, ear R
    web/profiles/cinema/manifest.json

    python tools/build_cinema.py
"""

import json
import os
from typing import Any, TypedDict

import numpy as np
from build_profiles import (
    ACTIVE,
    HRTFS,
    Arr,
    C,
    Profile,
    diffuse_tail,
    head,
    hrtf,
    image_sources,
    lp_mag,
    min_phase,
    smooth_oct,
    unit,
    write_wav_f32,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "web", "profiles", "cinema")
FS = 48000
YAWS: list[int] = list(range(-45, 46, 5))
NEAR_S = 0.06                        # orientation-dependent part (direct + early reflections)


class VSpeaker(TypedDict):
    id: str
    az: float                        # deg, + = left
    el: float                        # deg, + = up
    r: float                         # m
    mode: str                        # near / mid / far


SPEAKERS: list[VSpeaker] = [
    {"id": "L", "az": 30.0, "el": 0.0, "r": 2.5, "mode": "near"},
    {"id": "R", "az": -30.0, "el": 0.0, "r": 2.5, "mode": "near"},
    {"id": "C", "az": 0.0, "el": 0.0, "r": 2.5, "mode": "near"},
    {"id": "Lss", "az": 90.0, "el": 0.0, "r": 2.2, "mode": "mid"},
    {"id": "Rss", "az": -90.0, "el": 0.0, "r": 2.2, "mode": "mid"},
    {"id": "Lrs", "az": 135.0, "el": 0.0, "r": 2.3, "mode": "mid"},
    {"id": "Rrs", "az": -135.0, "el": 0.0, "r": 2.3, "mode": "mid"},
    {"id": "Ltf", "az": 45.0, "el": 45.0, "r": 2.2, "mode": "far"},
    {"id": "Rtf", "az": -45.0, "el": 45.0, "r": 2.2, "mode": "far"},
    {"id": "Ltr", "az": 135.0, "el": 45.0, "r": 2.2, "mode": "far"},
    {"id": "Rtr", "az": -135.0, "el": 45.0, "r": 2.2, "mode": "far"},
]
# distance mode -> (early-reflection gain, tail send), relative
MODES: dict[str, tuple[float, float]] = {"near": (0.55, 0.5), "mid": (1.0, 1.0), "far": (1.35, 1.7)}

ROOM: Profile = {
    "id": "cinema", "space_db": 0.0,
    "room": (7.0, 5.2, 2.9), "listener": (3.6, 2.6, 1.2),
    "front_az": 30.0, "front_r": 2.5,
    "wall_alpha": [0.25, 0.35, 0.50, 0.62, 0.70, 0.72, 0.72, 0.70, 0.68],
    "floor_alpha": [0.08, 0.12, 0.25, 0.45, 0.58, 0.62, 0.65, 0.66, 0.66],
    "ceil_alpha": [0.30, 0.45, 0.60, 0.70, 0.74, 0.75, 0.75, 0.74, 0.72],
    "rt60": [0.50, 0.44, 0.38, 0.33, 0.30, 0.29, 0.27, 0.24, 0.20],
    "drr_db": 7.0, "order": 3, "scatter": 0.4, "tail_hp": 100.0,
    "env": [],
}


def speaker(sp: VSpeaker, f: Arr, yaw: float, rng: np.random.Generator) -> tuple[list[Arr], list[Arr], float]:
    """Direct sound and early reflections (both ears) of one loudspeaker, direct at 1.5 ms."""
    w = 2 * np.pi * f
    lst = np.array(ROOM["listener"])
    v = unit(sp["az"], sp["el"])
    t0 = sp["r"] / C - 0.0015
    ph = np.exp(-1j * w * (sp["r"] / C - t0))
    direct = [hrtf(head(v, yaw), f, ear) * ph for ear in (0, 1)]
    early, t_mix = image_sources(ROOM, lst + sp["r"] * v, lst, f, rng, t0, yaw)
    g = MODES[sp["mode"]][0]
    return direct, [e * g for e in early], t_mix


def build() -> tuple[Arr, Arr, dict[str, Any], float]:
    rt_max = max(ROOM["rt60"])
    length = int(FS * (rt_max * 1.1 + 0.08))
    n = 1 << int(np.ceil(np.log2(length + FS * 0.2)))
    f = np.fft.rfftfreq(n, 1 / FS)
    band = (f > 200) & (f < 4000)

    def seed(k: int) -> np.random.Generator:       # same room for every orientation
        return np.random.default_rng(7919 * (k + 1) + 31)

    # ---- reference orientation ------------------------------------------
    ref = [speaker(sp, f, 0.0, seed(k)) for k, sp in enumerate(SPEAKERS)]
    t_mix = ref[0][2]

    # ---- shared diffuse tail --------------------------------------------
    Lx, Ly, Lz = ROOM["room"]
    lst = ROOM["listener"]
    first = 2 * min(lst[0], Lx - lst[0], lst[1], Ly - lst[1], lst[2], Lz - lst[2]) / C
    tail = diffuse_tail(ROOM, n, FS, f, np.random.default_rng(4242), max(0.004, first * 0.8), t_mix)
    e_dir = float(np.mean([np.sum(np.abs(d[0]) ** 2 + np.abs(d[1]) ** 2) for d, _, _ in ref]))
    e_tail = float(np.sum(np.abs(tail[0]) ** 2 + np.abs(tail[1]) ** 2))
    tail = [t * np.sqrt(e_dir * 10 ** (-ROOM["drr_db"] / 10) / e_tail) for t in tail]

    # ---- timbre: the screen channels flat in summed two-ear power ----------
    def pow2(x: list[Arr]) -> Arr:
        return np.asarray(0.5 * (np.abs(x[0]) ** 2 + np.abs(x[1]) ** 2))

    idx = {sp["id"]: k for k, sp in enumerate(SPEAKERS)}
    p_screen = 0.5 * pow2(ref[idx["C"]][0]) + 0.25 * pow2(ref[idx["L"]][0]) + 0.25 * pow2(ref[idx["R"]][0])
    eq = np.clip(np.sqrt(0.5 / np.maximum(smooth_oct(f, p_screen, 1 / 6), 1e-12)), 10 ** (-10 / 20), 10 ** (10 / 20))
    EQ = min_phase(eq, n)
    tail = [t * EQ * lp_mag(f, 16000.0) for t in tail]

    # ---- per-loudspeaker level: total two-ear energy 1 (200 Hz - 4 kHz) ---
    def energy(x: list[Arr]) -> float:
        return float(np.mean(np.abs(x[0][band]) ** 2 + np.abs(x[1][band]) ** 2))

    e_tail_eq = energy(tail)
    norm: list[float] = []
    for k, sp in enumerate(SPEAKERS):
        d, e, _ = ref[k]
        near_e = energy([(d[ear] + e[ear]) * EQ for ear in (0, 1)])
        send = MODES[sp["mode"]][1]
        norm.append(1.0 / np.sqrt(near_e + send ** 2 * e_tail_eq))

    # ---- to time domain ---------------------------------------------------
    near_len = int(NEAR_S * FS)
    fade = np.ones(near_len)
    nf = int(0.015 * FS)
    fade[-nf:] = 0.5 * (1 + np.cos(np.linspace(0, np.pi, nf)))
    chans: list[Arr] = []
    trunc = 0.0
    for yaw in YAWS:
        for k, sp in enumerate(SPEAKERS):
            d, e, _ = ref[k] if yaw == 0 else speaker(sp, f, float(yaw), seed(k))
            for ear in (0, 1):
                full = np.fft.irfft((d[ear] + e[ear]) * EQ, n) * norm[k]
                trunc = max(trunc, float(np.sum(full[near_len:] ** 2) / np.sum(full ** 2)))
                chans.append((full[:near_len] * fade).astype(np.float32))
    tfade = np.ones(length)
    nt = int(0.08 * FS)
    tfade[-nt:] = 0.5 * (1 + np.cos(np.linspace(0, np.pi, nt)))
    tail_td = [(np.fft.irfft(t, n)[:length] * tfade).astype(np.float32) for t in tail]

    info: dict[str, Any] = {
        "sends": [MODES[sp["mode"]][1] * norm[k] for k, sp in enumerate(SPEAKERS)],
        "near_s": near_len / FS, "tail_s": length / FS,
    }
    return np.stack(chans, axis=1), np.stack(tail_td, axis=1), info, float(10 * np.log10(max(trunc, 1e-30)))


def main() -> None:
    os.makedirs(OUT, exist_ok=True)
    for old in os.listdir(OUT):
        if old.endswith(".wav"):
            os.remove(os.path.join(OUT, old))
    entries: list[dict[str, Any]] = []
    manifest: dict[str, Any] = {
        "version": 1, "id": "cinema", "sample_rate": FS, "yaws": YAWS,
        "speakers": [dict(sp) for sp in SPEAKERS],
        "near_channels": "per yaw, per speaker (speakers order): ear L, ear R",
        "tail_channels": "ear L, ear R (mono send of every speaker, see sends)",
        "room": list(ROOM["room"]), "rt60_1k": ROOM["rt60"][4],
        "default_hrtf": HRTFS[0]["id"], "hrtfs": entries}
    for h in HRTFS:
        ACTIVE["id"] = h["id"]
        near, tail, info, trunc_db = build()
        fn_n, fn_t = f"cinema-{h['id']}_near_{FS}.wav", f"cinema-{h['id']}_tail_{FS}.wav"
        write_wav_f32(os.path.join(OUT, fn_n), near, FS)
        write_wav_f32(os.path.join(OUT, fn_t), tail, FS)
        entries.append({"id": h["id"], "label": h["label"], "note": h["note"],
                        "near": fn_n, "tail": fn_t, "sends": [round(s, 6) for s in info["sends"]]})
        manifest["near_s"], manifest["tail_s"] = info["near_s"], info["tail_s"]
        print(f"{h['id']:6s}: near {near.shape} tail {tail.shape}  truncation loss {trunc_db:.0f} dB", flush=True)
    with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    print("manifest written")


if __name__ == "__main__":
    main()
