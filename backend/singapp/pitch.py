"""Vocal pitch detection: McLeod Pitch Method (MPM) and YIN, both FFT-based.

Both methods share one autocorrelation pass:
    r(tau) = sum_j x[j] x[j+tau]                          (via FFT)
    m(tau) = sum_j (x[j]^2 + x[j+tau]^2)                  (via cumulative sums)
MPM uses the normalized square difference  nsdf = 2r/m.
YIN uses the difference d = m - 2r and its cumulative-mean normalization.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import maximum_filter1d, uniform_filter1d


def hz_to_midi(hz: float, a4: float = 440.0) -> float:
    return 69.0 + 12.0 * math.log2(hz / a4)


def _parabolic(y: np.ndarray, i: int) -> tuple[float, float]:
    """Sub-sample peak/valley position and value from three points."""
    if i <= 0 or i >= len(y) - 1:
        return float(i), float(y[i])
    a, b, c = float(y[i - 1]), float(y[i]), float(y[i + 1])
    den = a - 2.0 * b + c
    if abs(den) < 1e-12:
        return float(i), b
    delta = 0.5 * (a - c) / den
    if abs(delta) > 1.0:
        return float(i), b
    return i + delta, b - 0.25 * (a - c) * delta


@dataclass
class PitchResult:
    hz: float  # 0.0 when unvoiced
    clarity: float  # 0..1 periodicity confidence


class PitchDetector:
    """Monophonic pitch detector tuned for the human voice (default 75-1200 Hz)."""

    MPM_K = 0.90  # pick the first key maximum within 90% of the highest one

    def __init__(
        self,
        sr: int,
        fmin: float = 75.0,
        fmax: float = 1200.0,
        algorithm: str = "mpm",
        clarity_threshold: float = 0.80,
    ) -> None:
        self.sr = sr
        self.algorithm = algorithm
        self.clarity_threshold = clarity_threshold
        self.fmin = fmin
        self.fmax = fmax
        # Window must hold >= 2 periods of the lowest pitch with room to spare.
        self.window = 1 << int(math.ceil(math.log2(2.5 * sr / fmin)))
        self.nfft = 2 * self.window
        self.tau_min = max(2, int(math.floor(sr / fmax)))
        self.tau_max = min(int(math.ceil(sr / fmin)) + 1, self.window // 2)

    # ------------------------------------------------------------------ core
    def _terms(self, frames: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Return r and m for a (n_frames, window) array."""
        w = self.window
        frames = frames - frames.mean(axis=1, keepdims=True)
        spec = np.fft.rfft(frames, self.nfft, axis=1)
        r = np.fft.irfft(spec.real**2 + spec.imag**2, self.nfft, axis=1)[:, :w]
        c = np.concatenate(
            [np.zeros((frames.shape[0], 1)), np.cumsum(frames * frames, axis=1)], axis=1
        )
        tau = np.arange(w)
        m = c[:, w - tau] + (c[:, w : w + 1] - c[:, tau])
        return r, m

    def _pick_mpm(self, r: np.ndarray, m: np.ndarray) -> PitchResult:
        lim = self.tau_max + 2
        mm = m[:lim]
        if mm[0] <= 1e-10:
            return PitchResult(0.0, 0.0)
        nsdf = np.where(mm > 1e-12, 2.0 * r[:lim] / np.maximum(mm, 1e-12), 0.0)
        nonpos = np.flatnonzero(nsdf <= 0.0)
        if nonpos.size == 0:
            return PitchResult(0.0, 0.0)
        start = int(nonpos[0])
        s = nsdf[start:]
        pos = s > 0.0
        d = np.diff(pos.astype(np.int8))
        run_starts = np.flatnonzero(d == 1) + 1
        run_ends = np.flatnonzero(d == -1) + 1
        if run_ends.size < run_starts.size:
            run_ends = np.append(run_ends, s.size)
        peaks: list[int] = []
        for a, b in zip(run_starts, run_ends):
            tau = start + int(a) + int(np.argmax(s[a:b]))
            if tau > self.tau_max:
                break
            if tau >= self.tau_min:
                peaks.append(tau)
        if not peaks:
            return PitchResult(0.0, 0.0)
        vals = nsdf[peaks]
        threshold = self.MPM_K * float(vals.max())
        chosen = next(p for p, v in zip(peaks, vals) if v >= threshold)
        tau_f, val = _parabolic(nsdf, chosen)
        if tau_f <= 0:
            return PitchResult(0.0, 0.0)
        clarity = float(min(1.0, max(0.0, val)))
        return PitchResult(self.sr / tau_f, clarity)

    def _pick_yin(self, r: np.ndarray, m: np.ndarray) -> PitchResult:
        lim = self.tau_max + 2
        if m[0] <= 1e-10:
            return PitchResult(0.0, 0.0)
        d = np.maximum(m[:lim] - 2.0 * r[:lim], 0.0)
        cm = np.cumsum(d[1:])
        dp = np.ones_like(d)
        dp[1:] = d[1:] * np.arange(1, lim) / np.maximum(cm, 1e-12)
        lo, hi = self.tau_min, self.tau_max
        yin_threshold = max(0.05, 1.0 - self.clarity_threshold)
        below = np.flatnonzero(dp[lo : hi + 1] < yin_threshold)
        if below.size:
            tau = lo + int(below[0])
            while tau + 1 <= hi and dp[tau + 1] < dp[tau]:
                tau += 1
        else:
            tau = lo + int(np.argmin(dp[lo : hi + 1]))
        tau_f, val = _parabolic(dp, tau)
        if tau_f <= 0:
            return PitchResult(0.0, 0.0)
        clarity = float(min(1.0, max(0.0, 1.0 - val)))
        return PitchResult(self.sr / tau_f, clarity)

    def _pick(self, r: np.ndarray, m: np.ndarray) -> PitchResult:
        res = self._pick_yin(r, m) if self.algorithm == "yin" else self._pick_mpm(r, m)
        if res.hz <= 0.0 or not (self.fmin * 0.95 <= res.hz <= self.fmax * 1.05):
            return PitchResult(0.0, res.clarity)
        if res.clarity < self.clarity_threshold:
            return PitchResult(0.0, res.clarity)
        return res

    # --------------------------------------------------------------- public
    def detect(self, x: np.ndarray) -> PitchResult:
        """Detect the pitch of the last `window` samples of x."""
        if x.shape[0] < self.window:
            x = np.concatenate([np.zeros(self.window - x.shape[0], dtype=x.dtype), x])
        frame = np.asarray(x[-self.window :], dtype=np.float64)[None, :]
        r, m = self._terms(frame)
        return self._pick(r[0], m[0])

    def detect_track(
        self, x: np.ndarray, hop: int, batch: int = 1024, salience: "HarmonicSalience | None" = None
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """Offline pitch track. Frame i covers samples ending at (i+1)*hop.

        With `salience`, each frame is fused with the harmonic-salience estimate
        (see `fuse`), which keeps harmonised / doubled vocals on the lead note.
        Returns times (end of window, seconds), hz (0 = unvoiced), clarity, rms_db.
        """
        hann = np.hanning(self.window)
        all_cands: list[list[tuple[float, float]]] = []
        w = self.window
        x = np.asarray(x, dtype=np.float64)
        padded = np.concatenate([np.zeros(w), x])
        n = len(x) // hop
        times = (np.arange(n) + 1) * hop / self.sr
        hz = np.zeros(n)
        clar = np.zeros(n)
        rms = np.full(n, -120.0)
        view = np.lib.stride_tricks.sliding_window_view(padded, w)
        for b0 in range(0, n, batch):
            idx = (np.arange(b0, min(n, b0 + batch)) + 1) * hop  # window end in padded coords
            frames = view[idx]  # rows start at idx -> cover padded[idx: idx+w] -> x[idx-w: idx]
            ms = np.mean(frames * frames, axis=1)
            rms[b0 : b0 + len(idx)] = 10.0 * np.log10(ms + 1e-14)
            r, m = self._terms(frames)
            if salience is not None:
                spec = np.fft.rfft(frames * hann, self.nfft, axis=1)
                power = spec.real**2 + spec.imag**2
            for k in range(len(idx)):
                res = self._pick(r[k], m[k])
                if salience is not None:
                    voices = salience.estimate(power[k], 3) if ms[k] > 1e-9 else []
                    all_cands.append(lead_candidates(res, voices, salience.threshold, self.fmin, self.fmax))
                hz[b0 + k] = res.hz
                clar[b0 + k] = res.clarity
        if salience is not None:
            hz = viterbi_lead(all_cands)
        return times, hz, clar, rms


def _cents(a: float, b: float) -> float:
    return 1200.0 * math.log2(a / b)


class HarmonicSalience:
    """Predominant + multiple-F0 estimation by harmonic summation.

    Works on the magnitude spectrum, so it keeps working where a monophonic
    detector breaks: chords, harmonies, doubled or backing vocals. For each
    candidate F0 (10-cent grid) the salience is the weighted sum of the
    whitened spectral peaks at its harmonics. The strongest candidate is the
    lead voice; its harmonics are then cancelled and the search repeats for
    further voices (iterative estimation and cancellation, after Klapuri).
    """

    STEP_CENTS = 10.0
    DECAY = 0.84
    HARM_FMAX = 5000.0

    def __init__(self, sr: int, nfft: int, fmin: float = 75.0, fmax: float = 1200.0,
                 n_harm: int = 12, threshold: float = 0.55) -> None:
        self.sr = sr
        self.nfft = nfft
        self.df = sr / nfft
        self.nbins = nfft // 2 + 1
        self.threshold = threshold
        span = 1200.0 * math.log2(fmax / fmin)
        self.f0s = fmin * 2.0 ** (np.arange(0.0, span + self.STEP_CENTS, self.STEP_CENTS) / 1200.0)
        self.h = np.arange(1, n_harm + 1)
        freqs = self.f0s[:, None] * self.h[None, :]
        limit = min(self.HARM_FMAX, sr * 0.45)
        valid = freqs <= limit
        self.idx = np.clip(np.round(freqs / self.df).astype(int), 0, self.nbins - 1)
        self.w = (self.DECAY ** (self.h - 1))[None, :] * valid
        self.limit = limit
        self.env_k = max(3, int(round(160.0 / self.df)) | 1)
        self._win5 = np.arange(-2, 3)[None, :]

    def _whiten(self, power: np.ndarray) -> np.ndarray:
        mag = np.sqrt(np.maximum(power, 0.0))
        env = uniform_filter1d(mag, self.env_k, mode="nearest")
        peaks = np.maximum(mag - env, 0.0)  # keep only what stands above the local mean
        return maximum_filter1d(peaks, 3, mode="nearest")  # +-1 bin tolerance

    def _bins(self, f0: float) -> np.ndarray:
        hz = f0 * self.h
        return np.round(hz[hz <= self.limit] / self.df).astype(int)

    def _cancel(self, a: np.ndarray, f0: float) -> None:
        """Remove a found voice, assuming a smooth harmonic envelope: each
        partial loses at most the local average of its neighbours, so partials
        shared with another voice keep that voice's share."""
        bins = self._bins(f0)
        if bins.size == 0:
            return
        amps = a[bins]
        pad = np.concatenate([[amps[0]], amps, [amps[-1]]])
        smooth = np.minimum(amps, (pad[:-2] + pad[1:-1] + pad[2:]) / 3.0)
        idx = np.clip(bins[:, None] + self._win5, 0, a.size - 1)
        a[idx] = np.maximum(a[idx] - smooth[:, None], 0.0)

    def _odd_even(self, a: np.ndarray, f0: float) -> tuple[float, float]:
        bins = self._bins(f0)
        w = self.DECAY ** (self.h[: bins.size] - 1)
        vals = a[bins] * w
        return float(vals[0::2].sum()), float(vals[1::2].sum())  # h = 1,3,5.. / 2,4,6..

    def _fix_suboctave(self, a: np.ndarray, f0: float) -> float:
        """A candidate whose odd harmonics are empty is the octave-below ghost
        of a real voice (its even harmonics are that voice's partials)."""
        for _ in range(2):
            if f0 * 2 > self.f0s[-1]:
                break
            odd, even = self._odd_even(a, f0)
            if odd < 0.3 * even:
                f0 *= 2.0
            else:
                break
        return f0

    def _refine(self, mag: np.ndarray, f0: float) -> float:
        """Sharpen a grid estimate to a few cents: interpolate the actual peak
        of each of the first 8 harmonics (parabola on log magnitude), then take
        the magnitude-weighted mean of peak_freq / h."""
        h = self.h[:8]
        hz = f0 * h
        h, hz = h[hz <= self.limit], hz[hz <= self.limit]
        if h.size == 0:
            return f0
        b = np.round(hz / self.df).astype(int)
        idx = np.clip(b[:, None] + self._win5, 1, mag.size - 2)
        k = idx[np.arange(idx.shape[0]), np.argmax(mag[idx], axis=1)]
        lm = np.log(mag[k - 1] + 1e-12)
        cm = np.log(mag[k] + 1e-12)
        rm = np.log(mag[k + 1] + 1e-12)
        d = lm - 2 * cm + rm
        off = np.where(np.abs(d) > 1e-12, 0.5 * (lm - rm) / np.where(d == 0, 1, d), 0.0)
        peak_hz = (k + np.clip(off, -0.5, 0.5)) * self.df
        ok = np.abs(1200.0 * np.log2(peak_hz / hz)) <= 70  # partial missing / another voice's
        if not ok.any():
            return f0
        w = mag[k][ok]
        return float(np.sum(w * peak_hz[ok] / h[ok]) / np.sum(w))

    def estimate(self, power: np.ndarray, voices: int = 1) -> list[tuple[float, float]]:
        """Return up to `voices` (hz, confidence) pairs, strongest first."""
        mag = np.sqrt(np.maximum(power, 0.0))
        a = self._whiten(power)
        out: list[tuple[float, float]] = []
        ref_peak = 0.0
        attempts = 0
        while len(out) < voices and attempts < voices + 3:
            attempts += 1
            sal = (a[self.idx] * self.w).sum(axis=1)
            i = int(np.argmax(sal))
            peak = float(sal[i])
            if peak <= 1e-12:
                break
            conf = 1.0 - float(np.median(sal)) / peak
            delta = 0.0
            if 0 < i < len(sal) - 1:
                l, c, r = sal[i - 1], sal[i], sal[i + 1]
                den = l - 2 * c + r
                if abs(den) > 1e-12:
                    delta = max(-0.5, min(0.5, float(0.5 * (l - r) / den)))
            grid = float(self.f0s[i])
            fixed = self._fix_suboctave(a, grid)
            f = fixed * 2.0 ** (delta * self.STEP_CENTS / 1200.0)  # report sub-grid precision
            amps = a[self._bins(fixed)]
            n_harm = int((amps > 0.15 * float(a.max())).sum())
            self._cancel(a, fixed)  # cancel on the grid frequency: stable bin alignment
            f = self._refine(mag, f)
            if not out:
                ref_peak = peak
                out.append((f, conf if n_harm >= 4 else 0.0))
                continue
            # a real extra voice keeps several clear partials after the lead is removed;
            # leftovers of the lead are weak and sparse
            if peak < 0.3 * ref_peak:
                break
            if n_harm < 3:
                continue
            related = any(
                abs(_cents(f, g * k)) < 60 or abs(_cents(f * k, g)) < 60
                for g, _ in out for k in (1, 2, 3, 4)
            )
            if not related:
                out.append((f, peak / ref_peak))
        return out


def fuse(mono: PitchResult, lead: tuple[float, float] | None, threshold: float) -> PitchResult:
    """Combine a monophonic result (precise, but fooled by harmony) with the
    harmonic-salience lead (robust in mixtures, coarser)."""
    if lead is None or lead[1] < threshold:
        return mono
    s_hz, s_conf = lead
    if mono.hz <= 0.0:
        # Chords stay fairly periodic (MPM clarity >= ~0.6) even when no single period
        # fits; noise does not (<= ~0.1). Salience confidence alone can't tell them
        # apart (pink noise scores like a chord), so MPM's clarity is the noise gate.
        return PitchResult(s_hz, s_conf) if mono.clarity >= 0.45 else mono
    c = _cents(mono.hz, s_hz)
    if abs(c) < 60:
        return mono  # agree: keep the precise time-domain estimate
    for k in (2, 3, 4):
        if abs(c + 1200 * math.log2(k)) < 60:
            return PitchResult(s_hz, s_conf)  # mono locked onto a common subharmonic of a chord
        if abs(c - 1200 * math.log2(k)) < 60 and mono.clarity > 0.9:
            return mono  # salience picked a subharmonic; trust the clean periodicity
    return PitchResult(s_hz, s_conf) if s_conf > mono.clarity else mono


def lead_candidates(mono: PitchResult, voices: list[tuple[float, float]], threshold: float,
                    fmin: float = 75.0, fmax: float = 1200.0) -> list[tuple[float, float]]:
    """Candidate lead pitches for one frame, best guess first, each (hz, strength 0..1).

    [fused MPM+salience choice, raw MPM, every salience voice, octave alternatives
    of the best guess]. Strength is relative (best = 1), so the tracker can trade
    it against continuity with the previous frame."""
    best = fuse(mono, voices[0] if voices else None, threshold)
    if best.hz <= 0:
        return []  # frame not voiced: no candidates at all (noise must never become a note)
    out: list[tuple[float, float]] = []

    def add(hz: float, score: float) -> None:
        if fmin * 0.95 <= hz <= fmax * 1.05 and all(abs(_cents(hz, h)) > 60 for h, _ in out):
            out.append((hz, score))

    add(best.hz, 1.0)
    add(mono.hz, mono.clarity)
    for i, (hz, sc) in enumerate(voices):
        add(hz, 1.0 if i == 0 else sc)  # voice 0 is the reference strength; others are ratios
    # octave errors are the commonest mistake: offer the octave neighbours so the
    # tracker can step over a sub-harmonic ghost back onto the line it was following
    add(best.hz * 2.0, 0.6)
    add(best.hz / 2.0, 0.6)
    return out


class LeadTracker:
    """Causal continuity tracker for the lead voice.

    Overlapping voices (harmonies, backing singers, a crowd, reverb tails) make
    any frame-by-frame detector flip between voices or onto an octave ghost.
    The tracker keeps the line it is on while a nearby candidate stays
    reasonably strong; it follows a leap only once the new pitch has held
    (briefly when the old line is gone, longer when it must beat it). While a
    leap is unconfirmed the frame is left unvoiced rather than drawn wrong."""

    NEAR = 2.5  # semitones: a continuation, not a leap

    def __init__(self, frame_s: float, confirm_s: float = 0.025, release_s: float = 0.12) -> None:
        self.confirm = max(2, int(round(confirm_s / frame_s)))
        self.beat = 3 * self.confirm  # a leap must hold this long to override a live line
        self.release = max(2, int(round(release_s / frame_s)))
        self.reset()

    def reset(self) -> None:
        self.prev: float | None = None  # midi
        self.gap = 0
        self.pend: float | None = None
        self.pend_n = 0

    def update(self, cands: list[tuple[float, float]]) -> tuple[float, float] | None:
        if not cands:
            self.gap += 1
            if self.gap > self.release:
                self.prev = None  # phrase ended: the next onset may start anywhere
            self.pend, self.pend_n = None, 0
            return None
        best = cands[0]
        mb = hz_to_midi(best[0])
        if self.prev is None:
            return self._take(best, mb)
        near = [c for c in cands if abs(hz_to_midi(c[0]) - self.prev) <= self.NEAR]
        cont = max(near, key=lambda c: c[1]) if near else None
        if abs(mb - self.prev) <= self.NEAR:
            return self._take(best, mb)
        # the best guess is a leap: track how long it has held
        if self.pend is not None and abs(mb - self.pend) <= 1.0:
            self.pend_n += 1
        else:
            self.pend, self.pend_n = mb, 1
        if cont is not None and cont[1] >= 0.5 * best[1]:
            if self.pend_n >= self.beat and best[1] >= 1.3 * cont[1]:
                return self._take(best, mb)  # a real leap, outlasting e.g. a reverb tail
            self.prev = hz_to_midi(cont[0])
            self.gap = 0
            return cont  # stay on the line through near-ties and ghosts
        if self.pend_n >= self.confirm:
            return self._take(best, mb)
        self.gap += 1
        return None

    def _take(self, c: tuple[float, float], m: float) -> tuple[float, float]:
        self.prev = m
        self.gap = 0
        self.pend, self.pend_n = None, 0
        return c


def viterbi_lead(cands: list[list[tuple[float, float]]], jump_cost: float = 0.12,
                 voicing_cost: float = 0.6, unvoiced_cost: float = 0.55) -> np.ndarray:
    """Offline lead line: the globally cheapest path through every frame's candidates.

    cost = (1 - strength) per voiced frame + jump_cost per semitone moved
    + voicing_cost per voiced/unvoiced switch; staying unvoiced on a frame that
    has candidates costs unvoiced_cost. With the whole song available, a short
    octave ghost costs more to visit than to skip, while a sustained leap pays
    its jump once and is kept. Returns hz per frame (0 = unvoiced)."""
    n = len(cands)
    out = np.zeros(n)
    if n == 0:
        return out
    # state 0 = unvoiced, states 1.. = candidates of that frame
    prev_cost = np.array([0.0] + [1.0 - sc for _, sc in cands[0]])
    prev_m = np.array([np.nan] + [hz_to_midi(h) for h, _ in cands[0]])
    back: list[np.ndarray] = []
    for t in range(1, n):
        c = cands[t]
        cur_m = np.array([np.nan] + [hz_to_midi(h) for h, _ in c])
        emit = np.array([unvoiced_cost if c else 0.0] + [1.0 - sc for _, sc in c])
        # transition matrix prev -> cur
        pv = ~np.isnan(prev_m)
        cv = ~np.isnan(cur_m)
        trans = np.zeros((len(prev_m), len(cur_m)))
        both = pv[:, None] & cv[None, :]
        diff = np.abs(np.nan_to_num(prev_m)[:, None] - np.nan_to_num(cur_m)[None, :])
        trans[both] = jump_cost * diff[both]
        trans[pv[:, None] & ~cv[None, :]] = voicing_cost
        trans[~pv[:, None] & cv[None, :]] = voicing_cost
        total = prev_cost[:, None] + trans
        arg = np.argmin(total, axis=0)
        prev_cost = total[arg, np.arange(len(cur_m))] + emit
        back.append(arg)
        prev_m = cur_m
    # backtrack
    state = int(np.argmin(prev_cost))
    for t in range(n - 1, -1, -1):
        if state > 0:
            out[t] = cands[t][state - 1][0]
        if t > 0:
            state = int(back[t - 1][state])
    return out


def harmony_voices(lead_hz: float, voices: list[tuple[float, float]], fmin: float, limit: int) -> list[float]:
    """Harmony candidates: not the lead, within ~1.4 octaves of it, clearly
    present, and above the bottom of the range (sub-harmonic ghosts live there)."""
    out = []
    for hz, sc in voices:
        if abs(_cents(hz, lead_hz)) < 60 or sc < 0.35 or hz < fmin * 1.15:
            continue
        if not (lead_hz / 2.2 <= hz <= lead_hz * 2.2):
            continue
        out.append(hz)
    return out[:limit]


class PitchSmoother:
    """3-point median in the MIDI domain: removes single-frame octave spikes
    while keeping vibrato and bends intact."""

    def __init__(self) -> None:
        self.hist: list[float] = []

    def reset(self) -> None:
        self.hist.clear()

    def push(self, midi: float | None) -> float | None:
        if midi is None:
            self.hist.clear()
            return None
        self.hist.append(midi)
        if len(self.hist) > 3:
            self.hist.pop(0)
        if len(self.hist) < 3:
            return midi
        a, b, c = self.hist
        med = sorted((a, b, c))[1]
        # An isolated jump of ~an octave is almost always a detection error.
        if abs(c - med) > 9.0:
            return med
        return c if abs(c - med) < 1.0 else med


def median_filter_midi(midi: np.ndarray, size: int = 5) -> np.ndarray:
    """NaN-aware running median used for the offline reference track."""
    out = midi.copy()
    half = size // 2
    n = len(midi)
    for i in range(n):
        if np.isnan(midi[i]):
            continue
        seg = midi[max(0, i - half) : min(n, i + half + 1)]
        seg = seg[~np.isnan(seg)]
        if seg.size:
            out[i] = float(np.median(seg))
    return out


def segment_notes(
    times: np.ndarray,
    midi: np.ndarray,
    min_dur: float = 0.06,
    max_gap: float = 0.05,
    hysteresis: float = 0.75,
) -> list[tuple[float, float, int]]:
    """Group a pitch contour into semitone-snapped note blocks (start, end, midi)."""
    notes: list[tuple[float, float, int]] = []
    cur_note: int | None = None
    cur_start = 0.0
    cur_end = 0.0
    step = float(times[1] - times[0]) if len(times) > 1 else 0.01

    def close() -> None:
        if cur_note is not None and cur_end - cur_start >= min_dur:
            notes.append((float(cur_start), float(cur_end), int(cur_note)))

    for t, mv in zip(times, midi):
        if np.isnan(mv):
            if cur_note is not None and t - cur_end > max_gap:
                close()
                cur_note = None
            continue
        if cur_note is not None and abs(mv - cur_note) < hysteresis and t - cur_end <= max_gap + step:
            cur_end = float(t)
            continue
        close()
        cur_note = int(round(mv))
        cur_start = float(t) - step
        cur_end = float(t)
    close()
    return notes
