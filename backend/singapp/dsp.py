"""Real-time analysis chain.

    input block -> 4th-order 80 Hz high-pass -> [RNNoise] -> 200-sample hops ->
        Hann FFT (2048 window, 4096 FFT)
        -> minimum-statistics noise floor per bin
        -> spectral-subtraction gain (Strength slider) + broadband voice gate
        -> denoised window (zero-phase spectral gain) -> MPM / YIN pitch
        -> spectrum (1/12-octave smoothed, log 20 Hz-20 kHz), spectrogram column,
           frequency-coloured waveform columns
    every N hops (= target fps) one binary frame is packed for the WebSocket.

Noise processing only affects analysis; nothing here is played back.
"""

from __future__ import annotations

import collections
import copy
import math
import threading
from collections.abc import Callable

import numpy as np
from scipy.signal import butter, sosfilt, sosfilt_zi

from . import rnnoise
from .config import NoiseSettings, PitchSettings, Settings, ViewSettings
from .pitch import HarmonicSalience, LeadTracker, PitchDetector, PitchResult, PitchSmoother, harmony_voices, hz_to_midi, lead_candidates
from .protocol import pack_frame

N_SPEC = 384
N_SGRAM = 512  # ~native FFT resolution up to 5 kHz: crisp harmonics
SPEC_FMIN, SPEC_FMAX = 20.0, 20000.0

STEM_NOISE = NoiseSettings(enabled=True, strength=0.15, highpass=True, highpass_hz=70.0, rnnoise=False)


class HighPass:
    def __init__(self, sr: int, cutoff: float, order: int = 4) -> None:
        self.sos = butter(order, cutoff, btype="highpass", fs=sr, output="sos")
        self.zi = sosfilt_zi(self.sos) * 0.0

    def process(self, x: np.ndarray) -> np.ndarray:
        y, self.zi = sosfilt(self.sos, x, zi=self.zi)
        return y


class Ring:
    """Fixed-length history; latest() returns a contiguous oldest->newest view."""

    def __init__(self, n: int) -> None:
        self.n = n
        self.buf = np.zeros(2 * n)
        self.pos = 0

    def push(self, x: np.ndarray) -> None:
        n, k = self.n, len(x)
        if k >= n:
            self.buf[:n] = x[-n:]
            self.buf[n:] = x[-n:]
            self.pos = 0
            return
        end = self.pos + k
        if end <= n:
            self.buf[self.pos : end] = x
            self.buf[self.pos + n : end + n] = x
        else:
            first = n - self.pos
            self.buf[self.pos : n] = x[:first]
            self.buf[self.pos + n : 2 * n] = x[:first]
            rest = k - first
            self.buf[:rest] = x[first:]
            self.buf[n : n + rest] = x[first:]
        self.pos = end % n

    def latest(self) -> np.ndarray:
        return self.buf[self.pos : self.pos + self.n]


def _range_mean(cs: np.ndarray, lo: np.ndarray, hi: np.ndarray) -> np.ndarray:
    return (cs[hi + 1] - cs[lo]) / (hi - lo + 1)


class Analyzer:
    @staticmethod
    def timing(sr: int, settings: Settings) -> tuple[int, int]:
        """Samples per hop (~240 hops/s) and hops per emitted frame (the display rate)."""
        hop = max(64, int(round(sr / 240.0)))  # 200 samples @ 48 kHz
        return hop, max(1, int(round(sr / (settings.view.fps * hop))))

    def __init__(
        self,
        sr: int,
        settings: Settings,
        stem_mode: bool = False,
        on_pitch: Callable[[float, float, float], None] | None = None,
        source_id: int = 0,
    ) -> None:
        self.lock = threading.RLock()
        self.source_id = source_id  # 0 = microphone, 1 = singer stem (protocol field)
        self.sr = sr
        self.hop = Analyzer.timing(sr, settings)[0]
        self.on_pitch = on_pitch
        self.on_calibrated: Callable[[], None] | None = None
        self._shape_key: tuple | None = None
        self.configure(settings, stem_mode)

    # ------------------------------------------------------------ settings
    def configure(self, settings: Settings, stem_mode: bool | None = None) -> None:
        with self.lock:
            if stem_mode is not None:
                self.stem_mode = stem_mode
            self.noise: NoiseSettings = copy.copy(STEM_NOISE if self.stem_mode else settings.noise)
            self.pitch_cfg: PitchSettings = copy.copy(settings.pitch)
            self.view: ViewSettings = copy.copy(settings.view)
            p = self.pitch_cfg
            self.detector = PitchDetector(self.sr, p.fmin, p.fmax, p.algorithm, p.clarity)
            self.salience = HarmonicSalience(self.sr, self.detector.nfft, p.fmin, p.fmax)
            self.emit_every = Analyzer.timing(self.sr, settings)[1]
            hp_key = (self.noise.highpass, round(self.noise.highpass_hz, 1))
            key = (self.detector.window, round(self.view.sgram_fmax), hp_key, self.noise.rnnoise)
            if key != self._shape_key:
                self._shape_key = key
                self._rebuild()

    def _rebuild(self) -> None:
        sr = self.sr
        self.W = self.detector.window
        self.nfft = 2 * self.W
        self.win = np.hanning(self.W)
        self.norm = (2.0 / self.win.sum()) ** 2  # full-scale sine -> 0 dBFS
        self.df = sr / self.nfft
        nb = self.nfft // 2 + 1
        self.freqs = np.fft.rfftfreq(self.nfft, 1.0 / sr)

        f = np.geomspace(SPEC_FMIN, min(SPEC_FMAX, sr / 2 * 0.98), N_SPEC)
        self.spec_freqs = f
        half = 2 ** (1 / 24)
        self.spec_lo = np.clip(np.floor(f / half / self.df).astype(int), 1, nb - 1)
        self.spec_hi = np.clip(np.ceil(f * half / self.df).astype(int), 1, nb - 1)
        self.spec_hi = np.maximum(self.spec_hi, self.spec_lo)

        edges = np.linspace(0.0, min(self.view.sgram_fmax, sr / 2), N_SGRAM + 1)
        self.sg_lo = np.clip(np.floor(edges[:-1] / self.df).astype(int), 0, nb - 1)
        self.sg_hi = np.clip(np.ceil(edges[1:] / self.df).astype(int) - 1, 0, nb - 1)
        self.sg_hi = np.maximum(self.sg_hi, self.sg_lo)

        self.voice_band = (self.freqs >= 90.0) & (self.freqs <= 4000.0)
        self.tone_band = (self.freqs >= 60.0) & (self.freqs <= 12000.0)

        self.hpf = HighPass(sr, self.noise.highpass_hz) if self.noise.highpass else None
        self.rnn = None
        self.rnn_error = None
        if self.noise.rnnoise and not self.stem_mode:
            if sr != 48000:
                self.rnn_error = "RNNoise needs a 48 kHz stream"
            else:
                try:
                    self.rnn = rnnoise.RNNoiseStage()
                except RuntimeError as exc:
                    self.rnn_error = str(exc)
        self.reset()

    def reset(self) -> None:
        with self.lock:
            nb = self.nfft // 2 + 1
            self.ring = Ring(self.W)
            self.fifo = np.zeros(0)
            self.n_in = 0
            self.n_proc = 0
            self.t_ref = 0.0
            self.song_ref = math.nan
            self.ps: np.ndarray | None = None
            self.floor = np.full(nb, 1e-12)
            self.cur_min = np.full(nb, np.inf)
            self.mins: collections.deque[np.ndarray] = collections.deque(maxlen=12)
            self.sub_count = 0
            self.sub_len = max(1, int(0.25 * self.sr / self.hop))  # 12 x 0.25 s = 3 s window
            self.gains = np.ones(nb)
            self.gate_open = False
            self.gate_hold = 0
            self.gate_gain = 0.0
            self.vad_smooth = 1.0
            self.smoother = PitchSmoother()
            self.tracker = LeadTracker(self.hop / self.sr)
            self.slots = [0.0, 0.0]  # harmony voices 2 and 3, kept on stable lines
            self.slot_hold = [0, 0]
            self.slot_pend = [0.0, 0.0]
            self.slot_pend_n = [0, 0]
            self.harmony_confirm = max(2, int(round(0.04 * self.sr / self.hop)))  # ~40 ms to appear
            self.harmony_bridge = max(2, int(round(0.05 * self.sr / self.hop)))  # ~50 ms gaps bridged
            self.last_voices: list[tuple[float, float]] = []
            self.sal_phase = 0
            self.sg_ref = -40.0
            self.calib_left = 0
            self.calib_sum: np.ndarray | None = None
            self.calib_n = 0
            self._reset_accum()
            self.last_t = 0.0
            self.last_song_t = math.nan
            self.last_rms_db = -120.0

    def _reset_accum(self) -> None:
        nb = self.nfft // 2 + 1
        self.acc_power = np.zeros(nb)
        self.acc_hops = 0
        self.acc_pitch: list[tuple[float, float, float, float, float]] = []
        self.acc_wave: list[tuple[float, float, float]] = []

    def request_calibration(self, seconds: float = 1.5) -> None:
        with self.lock:
            self.calib_left = max(1, int(seconds * self.sr / self.hop))
            self.calib_sum = None
            self.calib_n = 0

    @property
    def calibrating(self) -> bool:
        return self.calib_left > 0

    # ------------------------------------------------------------ streaming
    def push(self, x: np.ndarray, t_end: float, song_t_end: float) -> list[bytes]:
        """Feed one input block (mono float). Returns packed frames ready to send."""
        frames: list[bytes] = []
        with self.lock:
            x = np.asarray(x, dtype=np.float64)
            self.n_in += len(x)
            self.t_ref = t_end
            self.song_ref = song_t_end
            y = self.hpf.process(x) if self.hpf is not None else x
            if self.rnn is not None:
                y = self.rnn.process(y.astype(np.float32)).astype(np.float64)
            self.fifo = np.concatenate([self.fifo, y]) if self.fifo.size else y
            hop = self.hop
            while self.fifo.size >= hop:
                h = self.fifo[:hop]
                self.fifo = self.fifo[hop:]
                self.n_proc += hop
                lag = (self.n_in - self.n_proc) / self.sr
                self._process_hop(h, self.t_ref - lag, self.song_ref - lag)
                if self.acc_hops >= self.emit_every:
                    frames.append(self._emit())
        return frames

    def _process_hop(self, h: np.ndarray, t: float, song_t: float) -> None:
        self.ring.push(h)
        x = self.ring.latest()
        spec = np.fft.rfft(x * self.win, self.nfft)
        p = spec.real**2 + spec.imag**2
        self.ps = p if self.ps is None else 0.7 * self.ps + 0.3 * p
        ps = self.ps
        hop_rms_db = 10.0 * math.log10(float(np.mean(h * h)) + 1e-14)
        n = self.noise
        strength = n.strength

        # --- noise floor: minimum statistics over ~3 s (sub-windows of 0.25 s)
        np.minimum(self.cur_min, ps, out=self.cur_min)
        self.sub_count += 1
        if self.sub_count >= self.sub_len:
            self.mins.append(self.cur_min.copy())
            self.cur_min[:] = np.inf
            self.sub_count = 0
        cand = self.cur_min.copy()
        for m in self.mins:
            np.minimum(cand, m, out=cand)
        cand *= 2.0  # bias compensation for the minimum of a smoothed periodogram
        if self.gate_open:
            rise = 10 ** (0.5 * self.hop / self.sr / 10.0)  # +0.5 dB/s while voice is present
            self.floor = np.minimum(self.floor * rise, cand)
        else:
            self.floor = cand

        if self.calib_left > 0:
            self.calib_sum = ps.copy() if self.calib_sum is None else self.calib_sum + ps
            self.calib_n += 1
            self.calib_left -= 1
            if self.calib_left == 0:
                learned = self.calib_sum / max(1, self.calib_n) * 1.3
                self.floor = learned
                self.mins.clear()
                for _ in range(self.mins.maxlen or 12):
                    self.mins.append(learned / 2.0)
                self.cur_min[:] = learned / 2.0
                if self.on_calibrated:
                    self.on_calibrated()

        # --- spectral suppression gain
        if n.enabled:
            snr = ps / np.maximum(self.floor, 1e-20)
            beta = 1.0 + 3.0 * strength
            gmin = 10 ** (-(6.0 + 30.0 * strength) / 20.0)
            g = np.sqrt(np.clip(1.0 - beta / np.maximum(snr, 1e-9), gmin * gmin, 1.0))
            g[1:-1] = 0.25 * g[:-2] + 0.5 * g[1:-1] + 0.25 * g[2:]
            self.gains = np.where(g > self.gains, g, 0.6 * self.gains + 0.4 * g)
            pd = p * self.gains**2
            e_sig = float(np.sum(ps[self.voice_band] * self.gains[self.voice_band] ** 2))
            e_noise = float(np.sum(self.floor[self.voice_band])) + 1e-20
            snr_db = 10.0 * math.log10(e_sig / e_noise + 1e-20)
            open_th = 4.0 + 10.0 * strength
            if snr_db > open_th and hop_rms_db > -72.0:
                self.gate_open = True
                self.gate_hold = int(0.08 * self.sr / self.hop)
            elif snr_db < open_th - 3.0 or hop_rms_db <= -72.0:
                self.gate_hold -= 1
                if self.gate_hold <= 0:
                    self.gate_open = False
            closed_gain = 10 ** (-(10.0 + 40.0 * strength) / 20.0)
        else:
            self.gains = np.ones_like(p)
            pd = p
            if hop_rms_db > -58.0:
                self.gate_open = True
                self.gate_hold = int(0.08 * self.sr / self.hop)
            else:
                self.gate_hold -= 1
                if self.gate_hold <= 0:
                    self.gate_open = False
            closed_gain = 1.0
        target = 1.0 if self.gate_open else closed_gain
        coef = 0.5 if target > self.gate_gain else 0.15
        self.gate_gain += (target - self.gate_gain) * coef

        # --- voice activity from RNNoise (if active) further gates the pitch
        voiced_gate = self.gate_open
        if self.rnn is not None:
            self.vad_smooth = max(self.rnn.vad, self.vad_smooth * 0.9)
            voiced_gate = voiced_gate and self.vad_smooth > 0.2

        # --- pitch: lead voice (+ harmony voices)
        hz_out, clarity = 0.0, 0.0
        extra: list[float] = []
        midi: float | None = None
        p = self.pitch_cfg
        if voiced_gate:
            if n.enabled:
                xc = x - x.mean()
                y = np.fft.irfft(np.fft.rfft(xc, self.nfft) * self.gains, self.nfft)[: self.W]
            else:
                y = x
            voices: list[tuple[float, float]] = self.last_voices
            if p.algorithm in ("auto", "salience") or p.voices > 1:
                # harmonic salience at 120 Hz (every 2nd hop) is plenty for candidates
                # and harmony lines; the lead itself is refreshed at 240 Hz via MPM
                self.sal_phase ^= 1
                if self.sal_phase or not voices:
                    voices = self.salience.estimate(pd, 3)
                    self.last_voices = voices
            if p.algorithm == "salience":
                lead = voices[0] if voices else None
                mono = PitchResult(0.0, 0.0)
                cands = [(f, c) for f, c in voices] if lead and lead[1] >= self.salience.threshold else []
            elif p.algorithm == "auto":
                mono = self.detector.detect(y)
                cands = lead_candidates(mono, voices, self.salience.threshold, p.fmin, p.fmax)
            else:  # mpm / yin: monophonic detector only, still continuity-tracked
                mono = self.detector.detect(y)
                cands = [(mono.hz, mono.clarity)] if mono.hz > 0 else []
            got = self.tracker.update(cands)
            clarity = mono.clarity
            if got:
                midi = hz_to_midi(got[0], p.a4)
                extra = harmony_voices(got[0], voices, p.fmin, p.voices - 1)
        else:
            self.tracker.update([])
        sm = self.smoother.push(midi)
        if sm is not None:
            hz_out = p.a4 * 2.0 ** ((sm - 69.0) / 12.0)
        if not voiced_gate:
            self.last_voices = []
        if hz_out > 0:
            hz2, hz3 = self._assign_slots(extra)
        else:
            self.slots, self.slot_hold = [0.0, 0.0], [0, 0]
            self.slot_pend, self.slot_pend_n = [0.0, 0.0], [0, 0]
            hz2 = hz3 = 0.0
        self.acc_pitch.append((t, hz_out, clarity, hz2, hz3))
        if self.on_pitch is not None:
            self.on_pitch(t, hz_out, clarity)

        # --- waveform column (min, max, tone)
        wv = h * self.gate_gain
        tb = pd[self.tone_band]
        tot = float(tb.sum())
        if tot > 1e-14:
            centroid = float(np.sum(self.freqs[self.tone_band] * tb) / tot)
            tone = min(1.0, max(0.0, math.log2(max(centroid, 100.0) / 100.0) / math.log2(60.0)))
        else:
            tone = 0.0
        self.acc_wave.append((float(wv.min()), float(wv.max()), tone))

        self.acc_power += pd
        self.acc_hops += 1
        self.last_t = t
        self.last_song_t = song_t
        self.last_rms_db = 10.0 * math.log10(float(np.mean(wv * wv)) + 1e-14)

    def _assign_slots(self, extra: list[float]) -> tuple[float, float]:
        """Keep each harmony voice on a stable output line. A new voice is only
        shown once it has persisted ~40 ms (real harmonies are sustained; reverb
        blips and one-off detections are not); short dropouts are bridged."""
        new = [0.0, 0.0]
        free = list(extra)
        for i, prev in enumerate(self.slots):
            if prev > 0 and free:
                j = min(range(len(free)), key=lambda k: abs(math.log2(free[k] / prev)))
                if abs(1200.0 * math.log2(free[j] / prev)) < 150.0:
                    new[i] = free.pop(j)
        for i in range(2):
            if new[i] > 0 or self.slots[i] > 0:
                continue
            pend = self.slot_pend[i]
            if pend > 0 and free:
                j = min(range(len(free)), key=lambda k: abs(math.log2(free[k] / pend)))
                if abs(1200.0 * math.log2(free[j] / pend)) < 100.0:
                    self.slot_pend[i] = free.pop(j)
                    self.slot_pend_n[i] += 1
                    if self.slot_pend_n[i] >= self.harmony_confirm:
                        new[i] = self.slot_pend[i]
                        self.slot_pend[i], self.slot_pend_n[i] = 0.0, 0
                    continue
            if free:
                self.slot_pend[i], self.slot_pend_n[i] = free.pop(0), 1
            else:
                self.slot_pend[i], self.slot_pend_n[i] = 0.0, 0
        for i in range(2):
            if new[i] > 0:
                self.slot_hold[i] = 0
            elif self.slots[i] > 0 and self.slot_hold[i] < self.harmony_bridge:  # bridge short dropouts
                self.slot_hold[i] += 1
                new[i] = self.slots[i]
        self.slots = new
        return new[0], new[1]

    def _emit(self) -> bytes:
        power = self.acc_power / max(1, self.acc_hops)
        cs = np.concatenate([[0.0], np.cumsum(power)])
        spec_db = 10.0 * np.log10(_range_mean(cs, self.spec_lo, self.spec_hi) * self.norm + 1e-14)

        sg_db = 10.0 * np.log10(_range_mean(cs, self.sg_lo, self.sg_hi) * self.norm + 1e-14)
        peak = float(sg_db.max())
        decay = 6.0 * self.acc_hops * self.hop / self.sr  # 6 dB/s auto-gain release
        self.sg_ref = max(peak, self.sg_ref - decay, -55.0)
        rng = 50.0  # dB shown from black to red; strong harmonics land in yellow-red
        sg = np.clip((sg_db - (self.sg_ref - rng)) / rng, 0.0, 1.0)

        t = self.last_t
        pitch = np.array([(pt - t, hz, c, h2, h3) for pt, hz, c, h2, h3 in self.acc_pitch], dtype=np.float64).reshape(-1, 5)
        wave = np.array(self.acc_wave, dtype=np.float64).reshape(-1, 3)
        frame = pack_frame(self.source_id, t, self.last_song_t, self.last_rms_db, self.gate_open, pitch, wave, spec_db, sg)
        self._reset_accum()
        return frame
