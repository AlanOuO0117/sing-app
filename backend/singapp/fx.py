"""Real-time vocal effects: the chain, Simple-panel macros, presets, A/B and FIFOs.

Signal flow for one mic block, at the engine sample rate:

    mic -> Noise Suppression (RNNoise @ 48 kHz) -> Gate -> EQ -> Compressor = voice
    voice                  -> Chorus -> c
    voice + c              -> Echo   -> e
    voice + c + e (stereo) -> Reverb -> r
    wet     = (c + e + r) * FX Level
    full    = Limiter((voice + wet) * Volume)   Discord, recordings ("Everything through app": Volume 1)
    monitor = Limiter(wet)           headphones while the Scarlett's Direct Monitor
                                     already plays the dry voice with zero latency

Bypass keeps only Noise Suppression: a clean voice for talking (Volume still applies).

Everything in FxChain runs on the audio input thread. Parameter changes are
handed over through FxEngine.pending and applied at the start of a block, so
the API threads never touch a plugin while it processes audio.
"""

from __future__ import annotations

import copy
import json
import threading
from pathlib import Path
from typing import Any

import numpy as np

from . import rnnoise
from .config import DATA_DIR

try:
    import pedalboard as pb
    from pedalboard.io import StreamResampler

    PEDALBOARD_ERROR: str | None = None
except Exception as exc:  # pragma: no cover - reported in the UI
    pb = None  # type: ignore[assignment]
    StreamResampler = None  # type: ignore[assignment,misc]
    PEDALBOARD_ERROR = f"pedalboard is not installed ({exc}). Run: pip install pedalboard"

FX_PATH = DATA_DIR / "fx.json"

# ---------------------------------------------------------------- parameters
# key: (default, min, max)
PARAMS: dict[str, tuple[float, float, float]] = {
    "cleanup.strength": (0.8, 0.0, 1.0),
    "gate.threshold_db": (-55.0, -80.0, -20.0),
    "gate.release_ms": (150.0, 20.0, 1000.0),
    "eq.lowcut_hz": (90.0, 20.0, 400.0),
    "eq.low_hz": (180.0, 60.0, 500.0),
    "eq.low_db": (0.0, -12.0, 12.0),
    "eq.mid_hz": (2500.0, 300.0, 6000.0),
    "eq.mid_db": (0.0, -12.0, 12.0),
    "eq.mid_q": (1.0, 0.3, 4.0),
    "eq.high_hz": (8000.0, 2000.0, 16000.0),
    "eq.high_db": (0.0, -12.0, 12.0),
    "comp.threshold_db": (-20.0, -50.0, 0.0),
    "comp.ratio": (3.0, 1.0, 20.0),
    "comp.attack_ms": (8.0, 0.5, 100.0),
    "comp.release_ms": (120.0, 10.0, 1000.0),
    "comp.makeup_db": (4.0, 0.0, 24.0),
    "chorus.mix": (0.0, 0.0, 1.0),
    "chorus.rate_hz": (0.8, 0.1, 5.0),
    "chorus.depth": (0.25, 0.0, 1.0),
    "chorus.delay_ms": (8.0, 1.0, 30.0),
    "echo.mix": (0.0, 0.0, 1.0),
    "echo.time_ms": (250.0, 30.0, 1500.0),
    "echo.feedback": (0.3, 0.0, 0.9),
    "reverb.mix": (0.25, 0.0, 1.0),
    "reverb.size": (0.5, 0.0, 1.0),
    "reverb.damping": (0.5, 0.0, 1.0),
    "reverb.width": (1.0, 0.0, 1.0),
    "limiter.threshold_db": (-1.0, -24.0, 0.0),
    "limiter.release_ms": (100.0, 10.0, 1000.0),
    "out.fx_level": (1.0, 0.0, 1.5),
}
SWITCHES: dict[str, bool] = {
    "cleanup.on": True,
    "gate.on": True,
    "eq.on": True,
    "comp.on": True,
    "chorus.on": False,
    "echo.on": False,
    "reverb.on": True,
    "limiter.on": True,
}
# Settings about your room, not about the sound: kept when a preset loads.
ROOM_KEYS = ("cleanup.on", "cleanup.strength", "gate.on", "gate.threshold_db", "gate.release_ms")

MACROS: dict[str, tuple[float, float, float]] = {  # Simple-panel knobs: (default, min, max)
    "reverb": (0.4, 0.0, 1.0),
    "echo": (0.0, 0.0, 1.0),
    "chorus": (0.0, 0.0, 1.0),
    "tone": (0.0, -1.0, 1.0),
}

MONITOR_MODES = ("direct", "app")
VOLUME_MAX = 10.0  # output volume for Discord + recordings: 0..1000% (+20 dB for very quiet mics)


def _volume(v: Any) -> float:
    try:
        return float(min(VOLUME_MAX, max(0.0, float(v))))
    except (TypeError, ValueError):
        return 1.0


def default_params() -> dict[str, Any]:
    p: dict[str, Any] = {k: v[0] for k, v in PARAMS.items()}
    p.update(SWITCHES)
    return p


def clean_params(patch: dict[str, Any]) -> dict[str, Any]:
    """Keep known keys only, clamp numbers, coerce switches."""
    out: dict[str, Any] = {}
    for k, v in patch.items():
        if k in PARAMS:
            _, lo, hi = PARAMS[k]
            try:
                out[k] = float(min(hi, max(lo, float(v))))
            except (TypeError, ValueError):
                continue
        elif k in SWITCHES:
            out[k] = bool(v)
    return out


def macro_patch(name: str, v: float) -> dict[str, Any]:
    """What one Simple-panel knob does to the Pro settings."""
    lo, hi = MACROS[name][1], MACROS[name][2]
    v = float(min(hi, max(lo, v)))
    on = v > 0.005
    if name == "reverb":
        return {"reverb.on": on, "reverb.mix": 0.6 * v, "reverb.size": 0.3 + 0.6 * v}
    if name == "echo":
        return {"echo.on": on, "echo.mix": 0.5 * v, "echo.feedback": 0.15 + 0.4 * v}
    if name == "chorus":
        return {"chorus.on": on, "chorus.mix": 0.6 * v, "chorus.depth": 0.15 + 0.35 * v}
    if name == "tone":  # -1 warm .. +1 bright
        if v < 0:
            return {"eq.on": True, "eq.low_db": 4.0 * -v, "eq.high_db": -5.0 * -v}
        return {"eq.on": True, "eq.low_db": -2.0 * v, "eq.high_db": 5.0 * v}
    raise KeyError(name)


# ---------------------------------------------------------------- presets
BUILTIN_PRESETS: dict[str, dict[str, Any]] = {
    "Dry": {"macros": {"reverb": 0.0, "echo": 0.0, "chorus": 0.0, "tone": 0.0}, "params": {}},
    "Small Room": {
        "macros": {"reverb": 0.3, "echo": 0.0, "chorus": 0.0, "tone": 0.0},
        "params": {"reverb.size": 0.25, "reverb.damping": 0.6},
    },
    "Warm Studio": {
        "macros": {"reverb": 0.35, "echo": 0.0, "chorus": 0.0, "tone": -0.4},
        "params": {"comp.ratio": 3.0, "comp.threshold_db": -22.0},
    },
    "Big Hall": {
        "macros": {"reverb": 0.75, "echo": 0.0, "chorus": 0.0, "tone": 0.0},
        "params": {"reverb.size": 0.9, "reverb.damping": 0.35},
    },
    "Stadium Echo": {
        "macros": {"reverb": 0.55, "echo": 0.55, "chorus": 0.0, "tone": 0.1},
        "params": {"echo.time_ms": 380.0},
    },
    "Karaoke": {
        "macros": {"reverb": 0.5, "echo": 0.3, "chorus": 0.0, "tone": 0.2},
        "params": {"echo.time_ms": 220.0},
    },
    "Radio": {
        "macros": {"reverb": 0.0, "echo": 0.0, "chorus": 0.0, "tone": 0.0},
        "params": {
            "eq.lowcut_hz": 300.0,
            "eq.mid_hz": 1800.0,
            "eq.mid_db": 6.0,
            "eq.high_hz": 4000.0,
            "eq.high_db": -12.0,
            "comp.ratio": 8.0,
            "comp.threshold_db": -28.0,
            "comp.makeup_db": 8.0,
        },
    },
    "Dreamy": {
        "macros": {"reverb": 0.9, "echo": 0.5, "chorus": 0.5, "tone": 0.3},
        "params": {"reverb.size": 0.95, "reverb.damping": 0.3, "echo.time_ms": 450.0, "echo.feedback": 0.55},
    },
}
DEFAULT_PRESET = "Warm Studio"


def build_preset(preset: dict[str, Any], keep_from: dict[str, Any] | None = None) -> tuple[dict[str, Any], dict[str, float]]:
    """Params + macros for a preset. Room settings (noise / gate) carry over."""
    params = default_params()
    macros = {k: v[0] for k, v in MACROS.items()}
    macros.update({k: float(v) for k, v in preset.get("macros", {}).items() if k in MACROS})
    for name, v in macros.items():
        params.update(macro_patch(name, v))
    params.update(clean_params(preset.get("params", {})))
    if keep_from:
        for k in ROOM_KEYS:
            if k in keep_from:
                params[k] = keep_from[k]
    return params, macros


# ---------------------------------------------------------------- audio FIFO
class AudioFifo:
    """Thread-safe stereo FIFO between two audio callbacks.

    Holds about `target` frames of slack. On underrun it outputs silence and
    refills to the target before playing again; if the reader's clock is slower
    (another device), the backlog is trimmed back to the target.
    """

    def __init__(self, capacity: int, target: int, channels: int = 2) -> None:
        self.cap = int(capacity)
        self.target = int(target)
        self.buf = np.zeros((self.cap, channels), dtype=np.float32)
        self.r = 0
        self.n = 0
        self.primed = False
        self.underruns = 0
        self.trims = 0
        self.lock = threading.Lock()

    def clear(self) -> None:
        with self.lock:
            self.r = self.n = 0
            self.primed = False

    def push(self, x: np.ndarray) -> None:
        m = len(x)
        if m == 0:
            return
        with self.lock:
            if m >= self.cap:
                x = x[-self.cap :]
                m = len(x)
            w = (self.r + self.n) % self.cap
            k = min(m, self.cap - w)
            self.buf[w : w + k] = x[:k]
            if k < m:
                self.buf[: m - k] = x[k:]
            self.n += m
            limit = max(self.target * 4, self.target + 4096)
            if self.n > min(self.cap, limit):
                drop = self.n - self.target
                self.r = (self.r + drop) % self.cap
                self.n -= drop
                self.trims += 1

    def pull_adaptive(self, m: int) -> np.ndarray:
        """Like pull(), but follows clock drift between two devices: when the backlog
        runs low it reads one sample less and stretches it to m (when high, one
        more and squeezes). ±1 sample per block is a ~0.2% speed change: inaudible,
        and it keeps the stream from running dry or piling up."""
        with self.lock:
            primed, n = self.primed, self.n
        if not primed or m < 64:
            return self.pull(m)
        if n < self.target * 0.4 + m:
            k = m - 2  # far behind: catch up faster (still < 0.5% speed change)
        elif n < self.target * 0.75 + m:
            k = m - 1
        elif n > self.target * 2.0 + m:
            k = m + 2
        elif n > self.target * 1.5 + m:
            k = m + 1
        else:
            return self.pull(m)
        x = self.pull(k)
        pos = np.linspace(0.0, k - 1, m)
        i = np.minimum(pos.astype(np.int64), k - 2)
        f = (pos - i)[:, None].astype(np.float32)
        return x[i] * (1.0 - f) + x[i + 1] * f

    def pull(self, m: int) -> np.ndarray:
        out = np.zeros((m, self.buf.shape[1]), dtype=np.float32)
        with self.lock:
            if not self.primed:
                if self.n < self.target + m:
                    return out
                self.primed = True
            k = min(m, self.n)
            first = min(k, self.cap - self.r)
            out[:first] = self.buf[self.r : self.r + first]
            if first < k:
                out[first:k] = self.buf[: k - first]
            self.r = (self.r + k) % self.cap
            self.n -= k
            if k < m:
                self.primed = False
                self.underruns += 1
        return out


# ---------------------------------------------------------------- noise suppression
class Cleanup:
    """RNNoise at 48 kHz inside a stream running at any rate, with a strength mix.

    RNNoise's output lags its input by DELAY samples (measured), so the original
    signal is delayed by the same amount before mixing: no comb filtering.
    """

    DELAY = 960  # samples at 48 kHz

    def __init__(self, sr: int) -> None:
        self.sr = sr
        self.stage = rnnoise.RNNoiseStage()
        self.resample = sr != 48000
        if self.resample:
            self.up = StreamResampler(sr, 48000, 1)
            self.down = StreamResampler(48000, sr, 1)
        self.dry = np.zeros(self.DELAY, dtype=np.float32)
        # Output arrives in whole RNNoise frames (plus resampler look-ahead), so keep
        # that much slack queued: measured need is 448 / 564 / 1088 samples at 48 / 44.1 / 96 kHz.
        self.prime = int(np.ceil(rnnoise.FRAME * sr / 48000)) + 32
        if self.resample:
            self.prime += int(np.ceil(140 * sr / 48000))
        self.fifo = np.zeros(self.prime, dtype=np.float32)
        self.latency_ms = self.DELAY / 48.0 + self.prime / sr * 1000.0
        self.underruns = 0

    def process(self, x: np.ndarray, strength: float) -> np.ndarray:
        x48 = self.up.process(x[None, :])[0] if self.resample else x
        self.dry = np.concatenate([self.dry, x48.astype(np.float32, copy=False)])
        den = self.stage.process(x48)
        m = len(den)
        if m:
            d = self.dry[:m]
            self.dry = self.dry[m:]
            y48 = den * strength + d * (1.0 - strength)
            y = self.down.process(y48[None, :].astype(np.float32))[0] if self.resample else y48
            self.fifo = np.concatenate([self.fifo, y.astype(np.float32, copy=False)])
        n = len(x)
        if len(self.fifo) >= n:
            out = self.fifo[:n]
            self.fifo = self.fifo[n:]
            return out
        # should not happen; re-prime so it cannot repeat every block
        self.underruns += 1
        out = np.zeros(n, dtype=np.float32)
        out[n - len(self.fifo) :] = self.fifo
        self.fifo = np.zeros(self.prime, dtype=np.float32)
        return out

    def close(self) -> None:
        self.stage.close()


# ---------------------------------------------------------------- the chain
class FxChain:
    """One instance of the chain. The engine runs two: a fast one without Noise
    Suppression for the headphones (inside the audio callback, so the effects
    land right on the Direct Monitor voice), and a full one with it for Discord
    and recordings (on a worker thread, where 30 ms of extra delay doesn't matter)."""

    def __init__(self, sr: int, cleanup: bool = True) -> None:
        if pb is None:
            raise RuntimeError(PEDALBOARD_ERROR)
        self.sr = sr
        self.ver = -1  # parameter version last applied (see FxEngine)
        self.gate = pb.NoiseGate(threshold_db=-55.0, ratio=10.0, attack_ms=1.0, release_ms=150.0)
        # two first-order high-passes = a 12 dB/octave low cut
        self.hpf = pb.HighpassFilter(90.0)
        self.hpf2 = pb.HighpassFilter(90.0)
        self.low = pb.LowShelfFilter(180.0, 0.0, 0.707)
        self.mid = pb.PeakFilter(2500.0, 0.0, 1.0)
        self.high = pb.HighShelfFilter(8000.0, 0.0, 0.707)
        self.comp = pb.Compressor(threshold_db=-20.0, ratio=3.0, attack_ms=8.0, release_ms=120.0)
        self.makeup = pb.Gain(4.0)
        self.chorus = pb.Chorus(rate_hz=0.8, depth=0.25, centre_delay_ms=8.0, feedback=0.0, mix=1.0)
        self.echo = pb.Delay(delay_seconds=0.25, feedback=0.3, mix=1.0)
        self.reverb = pb.Reverb(room_size=0.5, damping=0.5, wet_level=1.0, dry_level=0.0, width=1.0)
        # The limiter is a fast 30:1 compressor: level untouched below the ceiling, peaks
        # held within ~1 dB of it. (pedalboard's Limiter also adds 3.75 dB minus the
        # ceiling to everything, so -1 dB made the whole voice 4.75 dB louder.)
        self.lim_full = self._limiter()
        self.lim_wet = self._limiter()
        self.cleanup: Cleanup | None = None
        self.cleanup_error: str | None = None
        if cleanup:
            try:
                self.cleanup = Cleanup(sr)
            except Exception as exc:
                self.cleanup_error = str(exc)
        self.p = default_params()
        self.configure(self.p)

    def configure(self, p: dict[str, Any]) -> None:
        self.p = dict(p)
        self.gate.threshold_db = p["gate.threshold_db"]
        self.gate.release_ms = p["gate.release_ms"]
        self.hpf.cutoff_frequency_hz = p["eq.lowcut_hz"]
        self.hpf2.cutoff_frequency_hz = p["eq.lowcut_hz"]
        self.low.cutoff_frequency_hz = p["eq.low_hz"]
        self.low.gain_db = p["eq.low_db"]
        self.mid.cutoff_frequency_hz = p["eq.mid_hz"]
        self.mid.gain_db = p["eq.mid_db"]
        self.mid.q = p["eq.mid_q"]
        self.high.cutoff_frequency_hz = p["eq.high_hz"]
        self.high.gain_db = p["eq.high_db"]
        self.comp.threshold_db = p["comp.threshold_db"]
        self.comp.ratio = p["comp.ratio"]
        self.comp.attack_ms = p["comp.attack_ms"]
        self.comp.release_ms = p["comp.release_ms"]
        self.makeup.gain_db = p["comp.makeup_db"]
        self.chorus.rate_hz = p["chorus.rate_hz"]
        self.chorus.depth = p["chorus.depth"]
        self.chorus.centre_delay_ms = p["chorus.delay_ms"]
        self.echo.delay_seconds = p["echo.time_ms"] / 1000.0
        self.echo.feedback = p["echo.feedback"]
        self.reverb.room_size = p["reverb.size"]
        self.reverb.damping = p["reverb.damping"]
        self.reverb.width = p["reverb.width"]
        for lim in (self.lim_full, self.lim_wet):
            lim.threshold_db = p["limiter.threshold_db"]
            lim.release_ms = p["limiter.release_ms"]

    @staticmethod
    def _limiter() -> Any:
        return pb.Compressor(threshold_db=-1.0, ratio=30.0, attack_ms=0.5, release_ms=100.0)

    def _limit(self, lim: Any, x: np.ndarray) -> np.ndarray:
        return np.clip(self._run(lim, x.astype(np.float32)), -1.0, 1.0)  # clip: the attack's overshoot

    def _run(self, plugin: Any, x: np.ndarray) -> np.ndarray:
        return plugin.process(x, self.sr, reset=False)

    def process(self, x: np.ndarray, bypass: bool, volume: float = 1.0) -> tuple[np.ndarray, np.ndarray]:
        """x: mono (n,). Returns (full, monitor), each (n, 2) float32. `volume` scales
        full; above 100% the limiter always runs, so a boosted voice can't clip."""
        p = self.p
        n = len(x)
        v = x.astype(np.float32, copy=False)
        if p["cleanup.on"] and self.cleanup is not None:
            v = self.cleanup.process(v, p["cleanup.strength"])
        if bypass:
            full = np.repeat(v[None, :], 2, axis=0) * np.float32(volume)
            if volume > 1.0:
                full = self._limit(self.lim_full, full)
            return np.ascontiguousarray(full.T, dtype=np.float32), np.zeros((n, 2), dtype=np.float32)
        m = v[None, :]
        if p["gate.on"]:
            m = self._run(self.gate, m)
        if p["eq.on"]:
            m = self._run(self.hpf, m)
            m = self._run(self.hpf2, m)
            m = self._run(self.low, m)
            m = self._run(self.mid, m)
            m = self._run(self.high, m)
        if p["comp.on"]:
            m = self._run(self.comp, m)
            m = self._run(self.makeup, m)
        voice = m  # (1, n)
        wet = np.zeros((2, n), dtype=np.float32)
        send = voice
        if p["chorus.on"] and p["chorus.mix"] > 0:
            c = self._run(self.chorus, voice) * p["chorus.mix"]
            wet += c
            send = voice + c
        if p["echo.on"] and p["echo.mix"] > 0:
            e = self._run(self.echo, send) * p["echo.mix"]
            wet += e
            send = send + e
        if p["reverb.on"] and p["reverb.mix"] > 0:
            r = self._run(self.reverb, np.repeat(send, 2, axis=0)) * p["reverb.mix"]
            wet += r
        wet *= p["out.fx_level"]
        full = (wet + voice) * np.float32(volume)
        if p["limiter.on"] or volume > 1.0:
            full = self._limit(self.lim_full, full)
        if p["limiter.on"]:
            wet = self._limit(self.lim_wet, wet)
        return np.ascontiguousarray(full.T, dtype=np.float32), np.ascontiguousarray(wet.T, dtype=np.float32)

    @property
    def latency_ms(self) -> float:
        if self.p.get("cleanup.on") and self.cleanup is not None:
            return self.cleanup.latency_ms
        return 0.0

    def close(self) -> None:
        if self.cleanup is not None:
            self.cleanup.close()


# ---------------------------------------------------------------- persisted state + control
def _default_state() -> dict[str, Any]:
    params, macros = build_preset(BUILTIN_PRESETS[DEFAULT_PRESET])
    return {
        "params": params,
        "macros": macros,
        "bypass": False,
        "monitor_mode": "direct",  # direct = Scarlett Direct Monitor + effects only
        "monitor_level": 1.0,  # effects / voice level in the headphones
        "volume": 1.0,  # your voice in Discord + recordings, 0..VOLUME_MAX
        "discord": {"send": True, "device": None, "send_song": False},
        "record_fx": True,
        "record_mix": False,
        "preset": DEFAULT_PRESET,
        "modified": False,
        "user_presets": {},
        "ab": {"active": "A", "other": None},
    }


class FxEngine:
    """The persisted effects state plus the hand-off to the audio thread."""

    def __init__(self, path: Path = FX_PATH) -> None:
        self.path = path
        self.lock = threading.RLock()
        self.s = _default_state()
        self._load()
        self.mon_chain: FxChain | None = None
        self.full_chain: FxChain | None = None
        self.error: str | None = PEDALBOARD_ERROR
        # params snapshot + version: each chain re-configures itself when it sees a new version
        self._snap: dict[str, Any] = dict(self.s["params"])
        self._ver = 0
        self.latency_ms = 0.0

    # ------------------------------------------------ persistence
    def _load(self) -> None:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, dict):
            return
        s = self.s
        params = default_params()
        params.update(clean_params(raw.get("params") or {}))
        s["params"] = params
        macros = {k: v[0] for k, v in MACROS.items()}
        for k, v in (raw.get("macros") or {}).items():
            if k in MACROS:
                macros[k] = float(min(MACROS[k][2], max(MACROS[k][1], float(v))))
        s["macros"] = macros
        s["bypass"] = bool(raw.get("bypass", False))
        s["monitor_mode"] = raw.get("monitor_mode") if raw.get("monitor_mode") in MONITOR_MODES else "direct"
        s["monitor_level"] = float(min(1.5, max(0.0, raw.get("monitor_level", 1.0))))
        d = raw.get("discord") or {}
        s["volume"] = _volume(raw.get("volume", d.get("gain", 1.0)))  # was "Discord gain" (0..2)
        s["discord"] = {
            "send": bool(d.get("send", True)),
            "device": d.get("device") if isinstance(d.get("device"), str) else None,
            "send_song": bool(d.get("send_song", False)),
        }
        s["record_fx"] = bool(raw.get("record_fx", True))
        s["record_mix"] = bool(raw.get("record_mix", False))
        s["preset"] = raw.get("preset") if isinstance(raw.get("preset"), str) else None
        s["modified"] = bool(raw.get("modified", False))
        ups = raw.get("user_presets") or {}
        s["user_presets"] = {
            str(k): {"params": clean_params(v.get("params") or {}), "macros": v.get("macros") or {}}
            for k, v in ups.items()
            if isinstance(v, dict)
        }
        ab = raw.get("ab") or {}
        other = ab.get("other")
        if isinstance(other, dict) and isinstance(other.get("params"), dict):
            op = default_params()
            op.update(clean_params(other["params"]))
            other = {"params": op, "macros": other.get("macros") or {}, "preset": other.get("preset"), "modified": bool(other.get("modified"))}
        else:
            other = None
        s["ab"] = {"active": "B" if ab.get("active") == "B" else "A", "other": other}

    def save(self) -> None:
        with self.lock:
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.s, indent=2), encoding="utf-8")
            tmp.replace(self.path)

    # ------------------------------------------------ audio threads
    @property
    def chain(self) -> FxChain | None:
        """The headphone chain (None if effects could not start)."""
        return self.mon_chain

    def rebuild(self, sr: int) -> None:
        """New chains for a new sample rate (called with the audio streams closed)."""
        for old in (self.mon_chain, self.full_chain):
            if old is not None:
                old.close()
        self.mon_chain = self.full_chain = None
        if PEDALBOARD_ERROR:
            self.error = PEDALBOARD_ERROR
            return
        try:
            self.mon_chain = FxChain(sr, cleanup=False)
            self.full_chain = FxChain(sr, cleanup=True)
            self.error = None
        except Exception as exc:
            self.mon_chain = self.full_chain = None
            self.error = f"Effects failed to start: {exc}"

    def _sync(self, chain: FxChain) -> None:
        if chain.ver != self._ver:
            ver, snap = self._ver, self._snap
            chain.configure(snap)
            chain.ver = ver

    def process_monitor(self, x: np.ndarray) -> tuple[np.ndarray, np.ndarray] | None:
        """Headphones: no Noise Suppression, so nothing but the audio driver delays it."""
        chain = self.mon_chain
        if chain is None:
            return None
        self._sync(chain)
        return chain.process(x, self.s["bypass"])

    def process_full(self, x: np.ndarray) -> np.ndarray | None:
        """Discord and recordings: everything, including Noise Suppression."""
        chain = self.full_chain
        if chain is None:
            return None
        self._sync(chain)
        self.latency_ms = chain.latency_ms
        return chain.process(x, self.s["bypass"], self.s["volume"])[0]

    def kill(self, msg: str) -> None:
        self.error = msg
        self.mon_chain = self.full_chain = None

    def _push_params(self) -> None:
        self._snap = dict(self.s["params"])
        self._ver += 1

    # ------------------------------------------------ controls (API threads)
    def update(self, body: dict[str, Any]) -> None:
        with self.lock:
            s = self.s
            touched_sound = False
            if isinstance(body.get("macros"), dict):
                for name, v in body["macros"].items():
                    if name in MACROS:
                        lo, hi = MACROS[name][1], MACROS[name][2]
                        s["macros"][name] = float(min(hi, max(lo, float(v))))
                        s["params"].update(macro_patch(name, s["macros"][name]))
                        touched_sound = True
            if isinstance(body.get("params"), dict):
                patch = clean_params(body["params"])
                if patch:
                    s["params"].update(patch)
                    touched_sound = True
            if touched_sound:
                s["modified"] = s["preset"] is not None
                self._push_params()
            if body.get("toggle_bypass"):
                s["bypass"] = not s["bypass"]
            elif "bypass" in body and body["bypass"] is not None:
                s["bypass"] = bool(body["bypass"])
            if body.get("monitor_mode") in MONITOR_MODES:
                s["monitor_mode"] = body["monitor_mode"]
            if body.get("monitor_level") is not None:
                s["monitor_level"] = float(min(1.5, max(0.0, float(body["monitor_level"]))))
            if body.get("volume") is not None:
                s["volume"] = _volume(body["volume"])
            d = body.get("discord")
            if isinstance(d, dict):
                if d.get("toggle_send"):
                    s["discord"]["send"] = not s["discord"]["send"]
                elif d.get("send") is not None:
                    s["discord"]["send"] = bool(d["send"])
                if "device" in d:
                    s["discord"]["device"] = d["device"] if isinstance(d["device"], str) and d["device"] else None
                if d.get("send_song") is not None:
                    s["discord"]["send_song"] = bool(d["send_song"])
            if body.get("record_fx") is not None:
                s["record_fx"] = bool(body["record_fx"])
            if body.get("record_mix") is not None:
                s["record_mix"] = bool(body["record_mix"])
        self.save()

    def preset(self, action: str, name: str = "", new_name: str = "") -> None:
        name = name.strip()
        new_name = new_name.strip()
        with self.lock:
            s = self.s
            if action == "load":
                if name in BUILTIN_PRESETS:
                    src = BUILTIN_PRESETS[name]
                elif name in s["user_presets"]:
                    src = s["user_presets"][name]
                else:
                    raise KeyError(f"No preset called {name!r}")
                params, macros = build_preset(src, keep_from=s["params"])
                s["params"], s["macros"] = params, macros
                s["preset"], s["modified"] = name, False
                self._push_params()
            elif action == "save":
                if not name:
                    raise ValueError("Give the preset a name")
                if name in BUILTIN_PRESETS:
                    raise ValueError(f"{name!r} is a built-in preset: pick another name")
                s["user_presets"][name] = {"params": dict(s["params"]), "macros": dict(s["macros"])}
                s["preset"], s["modified"] = name, False
            elif action == "rename":
                if name not in s["user_presets"]:
                    raise KeyError(f"No saved preset called {name!r}")
                if not new_name or new_name in BUILTIN_PRESETS or new_name in s["user_presets"]:
                    raise ValueError("That name is empty or already used")
                s["user_presets"][new_name] = s["user_presets"].pop(name)
                if s["preset"] == name:
                    s["preset"] = new_name
            elif action == "delete":
                if name not in s["user_presets"]:
                    raise KeyError(f"No saved preset called {name!r}")
                del s["user_presets"][name]
                if s["preset"] == name:
                    s["preset"], s["modified"] = None, False
            else:
                raise ValueError("action must be load, save, rename or delete")
        self.save()

    def ab(self, action: str) -> None:
        """A/B compare: two complete versions of the sound to flip between."""
        with self.lock:
            s = self.s
            cur = {"params": dict(s["params"]), "macros": dict(s["macros"]), "preset": s["preset"], "modified": s["modified"]}
            if action == "switch":
                other = s["ab"]["other"] or copy.deepcopy(cur)
                s["params"], s["macros"] = dict(other["params"]), dict(other["macros"])
                s["preset"], s["modified"] = other.get("preset"), bool(other.get("modified"))
                s["ab"] = {"active": "B" if s["ab"]["active"] == "A" else "A", "other": cur}
                self._push_params()
            elif action == "copy":  # make the hidden slot equal to what you hear now
                s["ab"]["other"] = cur
            else:
                raise ValueError("action must be switch or copy")
        self.save()

    def preset_names(self) -> list[dict[str, Any]]:
        return [{"name": n, "builtin": True} for n in BUILTIN_PRESETS] + [
            {"name": n, "builtin": False} for n in sorted(self.s["user_presets"], key=str.lower)
        ]

    def state(self) -> dict[str, Any]:
        with self.lock:
            s = self.s
            chain = self.full_chain
            return {
                "available": chain is not None,
                "error": self.error,
                "cleanup_error": chain.cleanup_error if chain else None,
                "latency_ms": self.latency_ms,
                "params": dict(s["params"]),
                "macros": dict(s["macros"]),
                "bypass": s["bypass"],
                "monitor_mode": s["monitor_mode"],
                "monitor_level": s["monitor_level"],
                "volume": s["volume"],
                "volume_max": VOLUME_MAX,
                "discord": dict(s["discord"]),
                "record_fx": s["record_fx"],
                "record_mix": s["record_mix"],
                "preset": s["preset"],
                "modified": s["modified"],
                "presets": self.preset_names(),
                "ab_active": s["ab"]["active"],
                "ab_ready": s["ab"]["other"] is not None,
                "spec": {k: {"default": v[0], "min": v[1], "max": v[2]} for k, v in PARAMS.items()},
                "switch_defaults": dict(SWITCHES),
            }
