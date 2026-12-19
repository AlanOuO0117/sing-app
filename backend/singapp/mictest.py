"""Mic test: record a few seconds of the voice as Discord hears it, measure the
level, suggest an output volume, and play the take back in the headphones.

"As Discord hears it" is recorded from the cable's far end (CABLE Output, the device
Discord listens to), so Windows' volume on the cable is part of the measurement. When
the Discord send is off, the take is the effects chain's own output instead.

Threads: start / play / stop come from the API, feed() from the fx-full worker (which
also does the analysis), feed_cable() and render() from audio callbacks (append /
slice and multiply, nothing more)."""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from .fx import VOLUME_MAX

TARGET_DB = -18.0  # level of the loud parts (95th percentile of 50 ms RMS) a voice in Discord should reach
QUIET_PEAK_DB = -20.0  # a mic that never peaks above this needs more preamp gain (aim: -12..-6)
CLIP_PEAK_DB = -0.5  # the converter hit full scale
SILENT_DB = -60.0  # loud parts below this: nobody sang
CABLE_LOSS_DB = 1.5  # the cable delivers this much less than Sing App sent: Windows turned it down
CABLE_WAIT_S = 1.0  # give up on the cable take if it is still short this long after the mic's
ENVELOPE_BINS = 150


def _db(v: float) -> float:
    return 20.0 * math.log10(v) if v > 1e-9 else -180.0


def _loud_db(x: np.ndarray, sr: int) -> float:
    win = max(1, int(sr * 0.05))
    n = len(x) // win * win
    if n == 0:
        return -180.0
    rms = np.sqrt((x[:n].reshape(-1, win).astype(np.float64) ** 2).mean(axis=1))
    return _db(float(np.percentile(rms, 95)))


def _mono(x: np.ndarray) -> np.ndarray:
    return x.mean(axis=1) if x.ndim == 2 else x


def analyse(raw: np.ndarray, out: np.ndarray, sr: int, volume: float, sent: np.ndarray | None = None) -> dict[str, Any]:
    """raw: the mic (mono); out: what Discord got (stereo), recorded at `volume`;
    sent: what Sing App put into the cable, when `out` was recorded from its far end."""
    mono = _mono(out)
    raw_peak = _db(float(np.abs(raw).max())) if len(raw) else -180.0
    raw_loud = _loud_db(raw, sr)
    out_loud = _loud_db(mono, sr)
    sent_loud = _loud_db(_mono(sent), sr) if sent is not None else None
    cable_loss = round(sent_loud - out_loud, 1) if sent_loud is not None else None
    if raw_loud < SILENT_DB:
        verdict, rec = "silent", None
    else:
        # A turned-down cable is fixed in Windows, not with our volume: suggest the
        # volume for a cable at 100%, which the UI asks the user to set.
        level = sent_loud if cable_loss is not None and cable_loss > CABLE_LOSS_DB else out_loud
        if volume < 0.05:  # recorded at ~0%: nothing to measure the chain by
            rec = 1.0
        else:
            rec = 10 ** ((TARGET_DB - (level - _db(volume))) / 20.0)
            rec = round(min(VOLUME_MAX, max(0.1, rec)) * 20) / 20  # 5% steps
        if raw_peak >= CLIP_PEAK_DB:
            verdict = "clip"
        elif raw_peak < QUIET_PEAK_DB:
            verdict = "quiet"
        else:
            verdict = "good"
    bins = np.array_split(np.abs(mono), ENVELOPE_BINS) if len(mono) >= ENVELOPE_BINS else []
    return {
        "verdict": verdict,
        "recommended": rec,
        "volume": volume,
        "source": "cable" if sent is not None else "app",
        "cable_loss_db": cable_loss,
        "mic_peak_db": round(raw_peak, 1),
        "out_loud_db": round(out_loud, 1),
        "target_db": TARGET_DB,
        "envelope_db": [round(_db(float(b.max())), 1) for b in bins],
    }


class MicTest:
    def __init__(self) -> None:
        self.phase = "idle"  # idle | recording | done | playing
        self.seconds = 5.0
        self.which = "fx"  # what is playing: "fx" (as Discord hears it) or "raw" (the plain mic)
        self.result: dict[str, Any] | None = None
        self.sr = 0
        self.volume = 1.0
        self._raw: list[np.ndarray] = []
        self._out: list[np.ndarray] = []
        self._got = 0
        self._cable: list[np.ndarray] = []
        self._cable_got = 0
        self.cable = False  # recording the take from the cable's far end
        self._takes: dict[str, np.ndarray] = {}
        self._clip = np.zeros((0, 2), dtype=np.float32)
        self._pos = 0
        self._changed = False

    def start(self, sr: int, seconds: float, volume: float, cable: bool) -> None:
        self.phase = "idle"
        self.sr, self.seconds, self.volume, self.cable = sr, seconds, volume, cable
        self._raw, self._out, self._got = [], [], 0
        self._cable, self._cable_got = [], 0
        self.result = None
        self.phase = "recording"

    def feed_cable(self, x: np.ndarray) -> None:
        """Cable input callback: what Discord receives."""
        if self.phase == "recording" and self._cable_got < self.sr * self.seconds:
            self._cable.append(x.copy())
            self._cable_got += len(x)

    def feed(self, raw: np.ndarray, out: np.ndarray) -> None:
        """One batch from the fx-full worker: the mic and the full chain's output.
        Finishes the take once both it and the cable take are long enough."""
        if self.phase != "recording":
            return
        need = int(self.sr * self.seconds)
        if self._got < need:
            self._raw.append(raw.copy())
            self._out.append(out.copy())
        self._got += len(raw)
        if self._got < need:
            return
        if self.cable and self._cable_got < need:
            if self._got < need + self.sr * CABLE_WAIT_S:
                return
            self.cable = False  # the cable stopped delivering: measure inside the app
        raw_all = np.concatenate(self._raw)[:need]
        out_all = np.concatenate(self._out)[:need]
        heard = np.concatenate(self._cable)[:need] if self.cable else out_all
        self._raw, self._out, self._cable = [], [], []
        self._takes = {"fx": heard, "raw": np.repeat(raw_all[:, None], 2, axis=1)}
        self.result = analyse(raw_all, heard, self.sr, self.volume, sent=out_all if self.cable else None)
        self.phase = "done"
        self._changed = True

    def play(self, which: str, sr: int) -> None:
        if not self._takes or which not in self._takes:
            raise ValueError("Record a test first")
        if sr != self.sr:
            raise ValueError("The audio restarted since the test: record it again")
        self.phase = "done"
        self._clip, self._pos, self.which = self._takes[which], 0, which
        self.phase = "playing"

    def stop(self) -> None:
        if self.phase in ("recording", "playing"):
            self.phase = "done" if self.result else "idle"
            self._changed = True

    def render(self, frames: int, volume: float) -> np.ndarray | None:
        """Audio callback: the next block of the playback, or None. The "fx" take is
        rescaled to the current volume, so a new volume can be heard on the same take."""
        if self.phase != "playing":
            return None
        clip, pos = self._clip, self._pos
        k = max(0, min(frames, len(clip) - pos))
        out = np.zeros((frames, 2), dtype=np.float32)
        out[:k] = clip[pos : pos + k]
        if self.which == "fx" and self.volume > 0.05:
            out *= np.float32(volume / self.volume)
            np.clip(out, -1.0, 1.0, out=out)
        self._pos = pos + k
        if self._pos >= len(clip):
            self.phase = "done"
            self._changed = True
        return out

    def take_changed(self) -> bool:
        """True once after a recording finished or a playback ended (the worker then
        announces the new state)."""
        c, self._changed = self._changed, False
        return c

    def state(self) -> dict[str, Any]:
        return {"phase": self.phase, "seconds": self.seconds, "which": self.which, "result": self.result}
