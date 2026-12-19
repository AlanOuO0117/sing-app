"""The live mic analysis runs in its own process (singapp/live_analysis.py)."""
import sys
import threading
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from singapp.config import Settings  # noqa: E402
from singapp.live_analysis import LiveAnalysis  # noqa: E402
from singapp.protocol import unpack_frame  # noqa: E402

SR = 48000


def _wait(cond, seconds: float = 30.0) -> bool:
    end = time.time() + seconds
    while time.time() < end and not cond():
        time.sleep(0.05)
    return cond()


def _sing(la: LiveAnalysis, seconds: float, f0: float = 220.0) -> None:
    n = 256
    t = np.arange(int(SR * seconds)) / SR
    x = (0.3 * np.sin(2 * np.pi * f0 * t)).astype(np.float32)
    for i in range(0, len(x) - n, n):
        la.push(x[i : i + n], (i + n) / SR, float("nan"))


def test_frames_pitch_and_calibration_come_back_from_the_child() -> None:
    frames: list[bytes] = []
    calibrated = threading.Event()
    la = LiveAnalysis(SR, Settings(), frames.append, on_pitch=lambda *p: None, on_calibrated=calibrated.set)
    try:
        assert _wait(lambda: la._conn is not None), "the analysis process did not connect"
        _sing(la, 2.0)
        assert _wait(lambda: len(frames) > 60)
        hz = [h for f in frames[-20:] for h in unpack_frame(f)["pitch"][:, 1] if h > 0]
        assert hz and abs(1200 * np.log2(np.median(hz) / 220.0)) < 20
        la.request_calibration(0.2)
        assert la.calibrating
        _sing(la, 1.0)
        assert calibrated.wait(10) and not la.calibrating
    finally:
        la.close()


def test_a_crashed_child_is_started_again() -> None:
    frames: list[bytes] = []
    la = LiveAnalysis(SR, Settings(), frames.append, on_pitch=lambda *p: None, on_calibrated=lambda: None)
    try:
        assert _wait(lambda: la._conn is not None)
        conn = la._conn
        conn.send(("push", "not audio", 0.0, 0.0))  # the child logs the error and keeps going
        conn.close()  # the link breaks: the reader restarts the child
        assert _wait(lambda: la._conn is not None and la._conn is not conn)
        _sing(la, 1.0)
        assert _wait(lambda: len(frames) > 20)
    finally:
        la.close()
