"""The live analysis of the microphone, in its own process (singapp/child.py says why;
measured on the Scarlett at 128-sample buffers: the analysis thread inside the backend
cost ~7 headphone clicks per 90 s).

`LiveAnalysis` is what the engine sees: the parts of `Analyzer` it uses. Mic audio goes
to the child; frames (for the websocket), pitch points (a recording's pitch track) and
"calibrated" come back on a reader thread. A child that dies is started again.
"""

from __future__ import annotations

import os
import sys
import threading
import time
from collections.abc import Callable
from multiprocessing.connection import Client, Connection, Listener
from typing import Any

import numpy as np

from . import child
from .config import Settings
from .dsp import Analyzer


class LiveAnalysis:
    def __init__(self, sr: int, settings: Settings, emit_frame: Callable[[bytes], None],
                 on_pitch: Callable[[float, float, float], None], on_calibrated: Callable[[], None]) -> None:
        self.sr = sr
        self.settings = settings
        self.hop, self.emit_every = Analyzer.timing(sr, settings)
        self.rnn_error: str | None = None
        self.calibrating = False
        self._emit_frame, self._on_pitch, self._on_calibrated = emit_frame, on_pitch, on_calibrated
        self._conn: Connection | None = None
        self._send_lock = threading.Lock()
        self._stop = threading.Event()
        threading.Thread(target=self._run, name="live-analysis", daemon=True).start()

    # ------------------------------------------------ the engine's calls
    def push(self, x: np.ndarray, t_end: float, song_t_end: float) -> None:
        """Mic samples ending at engine time t_end (dropped while the child (re)starts)."""
        self._send(("push", x, t_end, song_t_end))

    def set_rate(self, sr: int) -> None:
        """A new stream rate: a fresh analyser."""
        self.sr = sr
        self.hop, self.emit_every = Analyzer.timing(sr, self.settings)
        self._send(("setup", sr, self.settings))

    def configure(self, settings: Settings) -> None:
        self.settings = settings
        self.hop, self.emit_every = Analyzer.timing(self.sr, settings)
        self._send(("configure", settings))

    def request_calibration(self, seconds: float = 1.5) -> None:
        self.calibrating = True
        self._send(("calibrate", seconds))

    def close(self) -> None:
        self._stop.set()
        self._send(("stop",))

    # ------------------------------------------------ plumbing
    def _send(self, msg: tuple[Any, ...]) -> None:
        with self._send_lock:
            if self._conn is not None:
                try:
                    self._conn.send(msg)
                except OSError:
                    self._conn = None  # the reader thread restarts it

    def _run(self) -> None:
        while not self._stop.is_set():
            key = os.urandom(16)
            proc = child.start(["singapp.live_analysis"], key.hex() + "\n", background=False)
            assert proc.stdout is not None
            address = proc.stdout.readline().strip()  # "" if it died before listening
            threading.Thread(target=_relay, args=(proc,), daemon=True).start()
            try:
                if not address:
                    raise OSError("the analysis process did not start")
                conn = Client(address, authkey=key)
                with self._send_lock:
                    conn.send(("setup", self.sr, self.settings))
                    self._conn = conn
                while True:
                    msg = conn.recv()
                    if msg[0] == "out":
                        for f in msg[1]:
                            self._emit_frame(f)
                        for p in msg[2]:
                            self._on_pitch(*p)
                    elif msg[0] == "info":
                        self.rnn_error = msg[1]
                    elif msg[0] == "calibrated":
                        self.calibrating = False
                        self._on_calibrated()
            except (EOFError, OSError) as exc:
                if not self._stop.is_set():
                    print(f"[analysis] restarting the mic analysis: {exc!r}", flush=True)
            finally:
                with self._send_lock:
                    self._conn = None
                child.kill_tree(proc)
            self._stop.wait(1.0)


def _relay(proc: Any) -> None:
    """The child's own messages (errors) into the backend log."""
    for line in proc.stdout:
        print(f"[analysis] {line}", end="", flush=True)


def main() -> None:
    """python -m singapp.live_analysis  (auth key as hex on stdin; prints its address)."""
    key = bytes.fromhex(sys.stdin.readline().strip())
    with Listener(authkey=key) as listener:
        print(listener.address, flush=True)
        conn = listener.accept()
    an: Analyzer | None = None
    pitch: list[tuple[float, float, float]] = []

    def setup(sr: int, settings: Settings) -> Analyzer:
        a = Analyzer(sr, settings, stem_mode=False, on_pitch=lambda *p: pitch.append(p), source_id=0)
        a.on_calibrated = lambda: conn.send(("calibrated",))
        conn.send(("info", a.rnn_error))
        return a

    while True:
        try:
            msg = conn.recv()
        except (EOFError, OSError):
            return  # the backend is gone
        kind = msg[0]
        if kind == "push" and an is not None:
            try:
                frames = an.push(*msg[1:])
            except Exception as exc:  # keep analysing whatever comes next
                print(f"mic analysis error: {exc!r}", flush=True)
                an.reset()
                continue
            if frames or pitch:
                conn.send(("out", frames, pitch[:]))
                pitch.clear()
        elif kind == "setup":
            an = setup(msg[1], msg[2])
        elif kind == "configure" and an is not None:
            an.configure(msg[1])
            conn.send(("info", an.rnn_error))
        elif kind == "calibrate" and an is not None:
            an.request_calibration(msg[1])
        elif kind == "stop":
            return


if __name__ == "__main__":
    main()
