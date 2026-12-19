import math
import struct
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from singapp.config import Settings  # noqa: E402
from singapp.dsp import Analyzer, Ring  # noqa: E402
from singapp.pitch import HarmonicSalience, PitchDetector, fuse, hz_to_midi, segment_notes  # noqa: E402
from singapp.protocol import HEADER  # noqa: E402

SR = 48000


def voice(f0: float, seconds: float, sr: int = SR, vibrato_cents: float = 0.0, noise_db: float | None = None,
          seed: int = 0) -> np.ndarray:
    """Harmonic 'vocal' tone with a weak fundamental, like a real voice."""
    t = np.arange(int(seconds * sr)) / sr
    inst = f0 * 2 ** (vibrato_cents / 1200 * np.sin(2 * np.pi * 5.5 * t))
    phase = 2 * np.pi * np.cumsum(inst) / sr
    amps = [0.5, 1.0, 0.7, 0.45, 0.3, 0.2, 0.12, 0.08]
    x = sum(a * np.sin((k + 1) * phase) for k, a in enumerate(amps))
    x = 0.2 * x / np.max(np.abs(x))
    if noise_db is not None:
        rng = np.random.default_rng(seed)
        x = x + rng.normal(0, 10 ** (noise_db / 20), len(x))
    return x


@pytest.mark.parametrize("algorithm", ["mpm", "yin"])
@pytest.mark.parametrize("f0", [82.4, 110.0, 196.0, 261.63, 440.0, 880.0, 1100.0])
def test_detector_accuracy(algorithm: str, f0: float) -> None:
    det = PitchDetector(SR, 75, 1200, algorithm, 0.8)
    x = voice(f0, 0.2)
    res = det.detect(x)
    assert res.hz > 0
    cents = 1200 * math.log2(res.hz / f0)
    assert abs(cents) < 5, f"{algorithm} {f0} Hz -> {res.hz:.2f} Hz ({cents:+.1f} c)"


def test_detector_rejects_noise() -> None:
    det = PitchDetector(SR, 75, 1200, "mpm", 0.8)
    rng = np.random.default_rng(1)
    voiced = sum(det.detect(rng.normal(0, 0.05, det.window)).hz > 0 for _ in range(50))
    assert voiced <= 3


def test_track_and_segmentation() -> None:
    det = PitchDetector(SR, 75, 1200, "mpm", 0.8)
    x = np.concatenate([voice(220.0, 0.5), np.zeros(SR // 5), voice(246.94, 0.5)])
    times, hz, clar, rms = det.detect_track(x, 480)
    midi = np.array([hz_to_midi(h) if h > 0 else np.nan for h in hz])
    notes = segment_notes(times, midi)
    assert [n[2] for n in notes] == [57, 59]
    assert abs((notes[0][1] - notes[0][0]) - 0.5) < 0.08


def test_ring() -> None:
    r = Ring(8)
    r.push(np.arange(5.0))
    r.push(np.arange(5.0, 11.0))
    assert list(r.latest()) == [3, 4, 5, 6, 7, 8, 9, 10]


def _run(an: Analyzer, x: np.ndarray, block: int = 256) -> list[bytes]:
    frames = []
    t = 0.0
    for i in range(0, len(x) - block + 1, block):
        t += block / SR
        frames += an.push(x[i : i + block], t, math.nan)
    return frames


def _decode(frame: bytes) -> dict:
    v, src, t, song_t, rms, gate, n_p, n_w, n_s, n_g = HEADER.unpack_from(frame)
    body = np.frombuffer(frame, dtype="<f4", offset=HEADER.size)
    o = 0
    pitch = body[o : o + 5 * n_p].reshape(-1, 5); o += 5 * n_p
    wave = body[o : o + 3 * n_w].reshape(-1, 3); o += 3 * n_w
    spec = body[o : o + n_s]; o += n_s
    sg = body[o : o + n_g]
    return dict(v=v, src=src, t=t, gate=gate, pitch=pitch, wave=wave, spec=spec, sg=sg)


def test_analyzer_frames_and_noise_gate() -> None:
    s = Settings()
    s.noise.enabled = True
    s.noise.strength = 0.6
    an = Analyzer(SR, s)
    rng = np.random.default_rng(3)
    room = rng.normal(0, 10 ** (-50 / 20), SR * 2)  # 2 s of -50 dBFS room noise
    sung = voice(196.0, 1.5, noise_db=-50, seed=4)
    frames = [_decode(f) for f in _run(an, np.concatenate([room, sung]))]

    # ~60 fps: 3.5 s -> ~210 frames
    assert 190 <= len(frames) <= 230
    f0 = frames[0]
    assert f0["v"] == 2 and f0["src"] == 0 and f0["spec"].shape == (384,) and f0["sg"].shape == (512,)

    noise_part = [f for f in frames if f["t"] < 2.0 and f["t"] > 1.0]
    voiced_in_noise = sum(int(np.sum(f["pitch"][:, 1] > 0)) for f in noise_part)
    assert voiced_in_noise == 0, "room noise must never produce pitch"

    sung_part = [f for f in frames if f["t"] > 2.3]
    hz = np.concatenate([f["pitch"][:, 1] for f in sung_part])
    assert np.mean(hz > 0) > 0.9
    cents = 1200 * np.log2(hz[hz > 0] / 196.0)
    assert np.max(np.abs(cents)) < 10
    assert all(f["gate"] == 1.0 for f in sung_part[2:])


def test_vibrato_is_preserved() -> None:
    s = Settings()
    an = Analyzer(SR, s)
    frames = [_decode(f) for f in _run(an, voice(330.0, 2.0, vibrato_cents=40))]
    hz = np.concatenate([f["pitch"][:, 1] for f in frames[20:]])
    cents = 1200 * np.log2(hz[hz > 0] / 330.0)
    assert 25 < np.max(cents) < 50 and -50 < np.min(cents) < -25


# ------------------------------------------------------------------ harmony
def _cents(a: float, b: float) -> float:
    return 1200 * math.log2(a / b)


HARMONY_CASES = [
    ("fifth", [(220.0, 1.0), (329.63, 0.7)]),
    ("major third", [(220.0, 1.0), (277.18, 0.7)]),
    ("minor third", [(293.66, 1.0), (349.23, 0.7)]),
    ("triad", [(261.63, 1.0), (329.63, 0.8), (392.0, 0.6)]),
    ("lead above", [(329.63, 1.0), (220.0, 0.6)]),
]


@pytest.mark.parametrize("name,parts", HARMONY_CASES, ids=[c[0] for c in HARMONY_CASES])
def test_harmony_voices(name: str, parts: list) -> None:
    det = PitchDetector(SR, 75, 1200, "mpm", 0.8)
    sal = HarmonicSalience(SR, det.nfft)
    x = sum(a * voice(f, 0.2) for f, a in parts)[-det.window:]
    power = np.abs(np.fft.rfft(x * np.hanning(det.window), det.nfft)) ** 2
    found = sal.estimate(power, 3)
    lead = fuse(det.detect(x), found[0] if found else None, sal.threshold)
    assert abs(_cents(lead.hz, parts[0][0])) < 10, f"lead {lead.hz:.1f}"
    got = [f for f, _ in found]
    for f, _ in parts:
        assert min(abs(_cents(g, f)) for g in got) < 15, f"{f} Hz missing from {got}"


def test_single_voice_has_no_phantom_harmony() -> None:
    det = PitchDetector(SR, 75, 1200, "mpm", 0.8)
    sal = HarmonicSalience(SR, det.nfft)
    for f in (98.0, 220.0, 440.0, 660.0):
        x = voice(f, 0.2, vibrato_cents=30)[-det.window:]
        power = np.abs(np.fft.rfft(x * np.hanning(det.window), det.nfft)) ** 2
        assert len(sal.estimate(power, 3)) == 1


def test_analyzer_reports_harmony_lines() -> None:
    s = Settings()
    s.noise.enabled = False
    s.pitch.voices = 2
    an = Analyzer(SR, s)
    x = voice(220.0, 1.0) + 0.7 * voice(329.63, 1.0)
    frames = [_decode(f) for f in _run(an, x)]
    pts = np.concatenate([f["pitch"] for f in frames[15:]])
    lead, second = pts[:, 1], pts[:, 3]
    assert np.mean(np.abs(1200 * np.log2(lead[lead > 0] / 220.0)) < 20) > 0.9
    assert np.mean(np.abs(1200 * np.log2(second[second > 0] / 329.63)) < 20) > 0.9
    assert np.mean(second > 0) > 0.8


# ------------------------------------------------------------------ lead tracking
def test_tracker_ignores_brief_octave_errors_but_follows_real_leaps() -> None:
    from singapp.pitch import LeadTracker

    tr = LeadTracker(1 / 240)
    out = []
    seq = [(220.0, [(220.0, 0.9)])] * 40
    seq += [(110.0, [(110.0, 0.9), (220.0, 0.8)])] * 3  # 3-frame sub-octave glitch
    seq += [(220.0, [(220.0, 0.9)])] * 40
    seq += [(440.0, [(440.0, 0.9)])] * 40  # a real octave leap that holds
    for _, cands in seq:
        got = tr.update(cands)
        out.append(got[0] if got else 0.0)
    assert all(v != 110.0 for v in out), "glitch must not reach the output"
    assert out[40:43] == [220.0] * 3, "the nearby candidate carries the line through the glitch"
    assert out[-1] == 440.0 and out[-30] == 440.0, "a sustained leap is followed"


def _formant_voice(notes: list, vib_c: float, seed: int) -> np.ndarray:
    from scipy.signal import lfilter

    r = np.random.default_rng(seed)
    out = []
    for f0, dur in notes:
        n = int(dur * SR)
        t = np.arange(n) / SR
        cents = vib_c * np.sin(2 * np.pi * 5.3 * t + r.uniform(0, 6)) * np.minimum(1, t / 0.3)
        ph = 2 * np.pi * np.cumsum(f0 * 2 ** (cents / 1200)) / SR
        src = sum((1 / k) * np.sin(k * ph) for k in range(1, 30) if k * f0 < 8000)
        for formant, bw in ((700, 110), (1220, 120), (2600, 160)):
            rr = np.exp(-np.pi * bw / SR)
            th = 2 * np.pi * formant / SR
            src = lfilter([1 - rr], [1, -2 * rr * np.cos(th), rr * rr], src)
        out.append(src * np.minimum(1, np.minimum(t / 0.04, (dur - t) / 0.06)))
    x = np.concatenate(out)
    return x / np.abs(x).max()


def test_sung_harmony_with_vibrato() -> None:
    mel = [(220.0, 0.6), (246.94, 0.6), (261.63, 0.9)]
    har = [(277.18, 0.6), (311.13, 0.6), (329.63, 0.9)]  # a third above, own vibrato
    x = 0.3 * (_formant_voice(mel, 35, 1) + 0.75 * _formant_voice(har, 30, 2))
    s = Settings()
    s.noise.enabled = False
    frames = [_decode(f) for f in _run(Analyzer(SR, s), x)]
    pts = np.concatenate([f["pitch"] + np.array([f["t"], 0, 0, 0, 0]) for f in frames])

    def target(notes: list, tt: float):
        acc = 0.0
        for f0, d in notes:
            if acc + 0.08 < tt < acc + d - 0.08:
                return f0
            acc += d
        return None

    lead_ok = harm_ok = total = 0
    for tt, h1, _, h2, h3 in pts:
        a, b = target(mel, tt), target(har, tt)
        if a is None:
            continue
        total += 1
        lead_ok += h1 > 0 and abs(_cents(h1, a)) < 50
        harm_ok += any(v > 0 and abs(_cents(v, b)) < 50 for v in (h2, h3))
    assert lead_ok / total > 0.75
    assert harm_ok / total > 0.6


def test_viterbi_reference_skips_ghosts_keeps_leaps() -> None:
    from singapp.pitch import viterbi_lead

    line = [220.0] * 30 + [440.0] * 30  # a real, sustained octave leap
    cands = [[(f, 1.0), (f / 2, 0.6)] for f in line]
    for k in (10, 11, 12, 45):  # brief sub-octave ghosts ranked first
        f = line[k]
        cands[k] = [(f / 2, 1.0), (f, 0.8)]
    out = viterbi_lead(cands)
    assert np.allclose(out[:30], 220.0) and np.allclose(out[30:], 440.0)
