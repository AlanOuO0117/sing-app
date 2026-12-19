"""The singer's visuals for a whole song, computed once per song and cached.

The live analyser only knows the past. Running the same `Analyzer` (stem
settings) over the whole vocals stem ahead of time lets every singer panel draw
any moment of the song: what is coming up after the playhead, and the right
picture straight after a seek. It also takes the singer's analysis off the live
DSP thread, which then only has the microphone to keep up with.

Cache: data/library/<id>/viz.bin, already in the wire format below. It is rebuilt
when `cache_key` changes (analysis settings or VIZ_VERSION).

Wire format (GET /api/songs/<id>/viz), little-endian, decoded by
frontend/src/lib/feeds.ts:
    u32   header length in bytes (a multiple of 4)
    JSON  header: key, hop_rate, hop_t0, frame_rate, frame_t0,
          arrays: [[name, dtype, shape], ...] in body order
    body  the arrays, float32 ones first so every array stays 4-byte aligned:
          pitch     f4 (hops, 3)     lead, harmony 2, harmony 3 in Hz (0 = silent)
          wave      f4 (hops, 3)     min, max, tone 0..1
          spectrum  u1 (frames, 384) dBFS as (dB + 120) * 2
          sgram     u1 (frames, 512) 0..1 as * 255
Hop k is at song time hop_t0 + k / hop_rate; frame j at frame_t0 + j / frame_rate.
"""

from __future__ import annotations

import hashlib
import json
import math
import multiprocessing
import os
import struct
import subprocess
import sys
import threading
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, wait
from dataclasses import asdict
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from . import child, library
from .config import Settings
from .dsp import Analyzer
from .protocol import unpack_frame

VIZ_VERSION = 1
SPEC_DB_FLOOR = -120.0  # spectrum bytes: 0.5 dB steps upward from here
_BLOCK = 4096  # samples fed to the analyser at a time


def cache_key(settings: Settings) -> str:
    """Everything the stored picture depends on."""
    basis = [VIZ_VERSION, asdict(settings.pitch), settings.view.sgram_fmax, settings.view.fps]
    return hashlib.sha1(json.dumps(basis, sort_keys=True).encode()).hexdigest()[:12]


def viz_path(song_id: str) -> Path:
    return library.song_dir(song_id) / "viz.bin"


def cached_key(path: Path) -> str | None:
    """Key stored in a cache file's header, or None when there is no usable file."""
    try:
        with open(path, "rb") as f:
            (n,) = struct.unpack("<I", f.read(4))
            return json.loads(f.read(n)).get("key")
    except (OSError, ValueError, struct.error):
        return None


_WARMUP_S = 3.0  # the analyser's noise floor and pitch tracker settle within ~3 s

_samples_done: Any = None  # in a worker process: shared count of samples analysed (progress)


def _count_into(counter: Any) -> None:
    global _samples_done
    _samples_done = counter


def _analyse(job: tuple[np.ndarray, int, int, int, Settings]) -> list[dict[str, Any]]:
    """Frames of one chunk. `x` starts `lead` samples before the chunk (warm-up audio,
    on the frame grid); `offset` is the sample index of x[0] in the song."""
    x, sr, offset, lead, settings = job
    an = Analyzer(sr, settings, stem_mode=True, source_id=1)
    keep_after = (offset + lead) / sr + 1e-9
    out = []
    for i in range(0, len(x), _BLOCK):
        block = x[i : i + _BLOCK]
        for frame in an.push(block, (offset + i + len(block)) / sr, math.nan):
            d = unpack_frame(frame)
            if d["t"] > keep_after:
                out.append(d)
        if _samples_done is not None:
            with _samples_done.get_lock():
                _samples_done.value += len(block)
    return out


def build(vocals: np.ndarray, sr: int, settings: Settings,
          progress: Callable[[float], None] = lambda _: None,
          cancelled: Callable[[], bool] = lambda: False,
          workers: int = 1) -> bytes | None:
    """Analyse a mono vocal stem; returns the encoded file, or None if cancelled.

    With workers > 1 the song is cut into chunks analysed in parallel processes. Each
    chunk starts on the frame grid and is preceded by a few seconds of warm-up audio,
    so it yields the same hop and frame times as one pass over the whole song."""
    probe = Analyzer(sr, settings, stem_mode=True, source_id=1)
    hop, hops_per_frame = probe.hop, probe.emit_every
    frame_len = hop * hops_per_frame
    n = len(vocals)
    parts = 1 if workers <= 1 else workers * 2  # more chunks than workers: steadier progress, better balance
    per = max(frame_len, -(-n // parts // frame_len) * frame_len)  # chunk length, on the grid
    warm = int(round(_WARMUP_S * sr / frame_len)) * frame_len
    jobs = []
    for start in range(0, n, per):
        s0 = max(0, start - warm)
        jobs.append((vocals[s0 : start + per], sr, s0, start - s0, settings))

    chunks: list[list[dict[str, Any]]] = []
    if workers <= 1:
        for k, job in enumerate(jobs):
            if cancelled():
                return None
            chunks.append(_analyse(job))
            progress((k + 1) / len(jobs))
    else:
        # progress from the samples the workers have analysed, not finished chunks: the
        # first chunk takes a while, and a bar stuck at 0% looks broken
        done = multiprocessing.get_context("spawn").Value("q", 0)
        total = sum(len(job[0]) for job in jobs)
        with ProcessPoolExecutor(max_workers=workers, initializer=_count_into, initargs=(done,)) as ex:
            futures = [ex.submit(_analyse, job) for job in jobs]
            while wait(futures, timeout=0.5).not_done:
                progress(min(0.99, done.value / total))
            chunks = [f.result() for f in futures]
        progress(1.0)
    frames = [d for chunk in chunks for d in chunk]

    hop_rate = sr / hop
    arrays = {
        "pitch": np.concatenate([d["pitch"][:, [1, 3, 4]] for d in frames]) if frames else np.zeros((0, 3)),  # hz, hz2, hz3
        "wave": np.concatenate([d["wave"] for d in frames]) if frames else np.zeros((0, 3)),
        "spectrum": np.stack([d["spectrum"] for d in frames]) if frames else np.zeros((0, 0)),
        "sgram": np.stack([d["sgram"] for d in frames]) if frames else np.zeros((0, 0)),
    }
    head = {
        "key": cache_key(settings),
        "hop_rate": hop_rate,
        "hop_t0": hop / sr,  # each hop is stamped at its end
        "frame_rate": hop_rate / hops_per_frame,
        "frame_t0": frame_len / sr,
    }
    return encode(head, arrays)


def encode(head: dict[str, Any], arrays: dict[str, np.ndarray]) -> bytes:
    body = [
        arrays["pitch"].astype("<f4"),
        arrays["wave"].astype("<f4"),
        np.clip(np.round((arrays["spectrum"] - SPEC_DB_FLOOR) * 2.0), 0, 255).astype(np.uint8),
        np.clip(np.round(arrays["sgram"] * 255.0), 0, 255).astype(np.uint8),
    ]
    names = ("pitch", "wave", "spectrum", "sgram")
    head = {**head, "arrays": [[nm, a.dtype.str, list(a.shape)] for nm, a in zip(names, body)]}
    hj = json.dumps(head).encode()
    hj += b" " * (-len(hj) % 4)
    return struct.pack("<I", len(hj)) + hj + b"".join(np.ascontiguousarray(a).tobytes() for a in body)


class VizBuilder:
    """Keeps the loaded song's visuals ready: uses the cache, or builds it. The build runs
    as its own process (`python -m singapp.songviz`), so the heavy analysis can't hold up
    the audio or the live mic analysis. Only the newest request matters: an outdated
    build is stopped."""

    def __init__(self, on_change: Callable[[], None]) -> None:
        self.on_change = on_change
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="songviz")
        self.lock = threading.Lock()
        self._status: dict[str, Any] = self._blank()
        self._proc: subprocess.Popen[str] | None = None
        self._gen = 0  # bumped by every request / forget: a build only reports while its gen is current

    @staticmethod
    def _blank() -> dict[str, Any]:
        return {"song_id": None, "key": None, "ready": False, "progress": 0.0, "error": None}

    def state(self) -> dict[str, Any]:
        with self.lock:
            return dict(self._status)

    def forget(self) -> None:
        with self.lock:
            self._gen += 1
            self._status = self._blank()
            self._stop_build()
        self.on_change()

    def _stop_build(self) -> None:
        if self._proc is not None:
            child.kill_tree(self._proc)

    def request(self, song_id: str, settings: Settings) -> None:
        key = cache_key(settings)
        with self.lock:
            s = self._status
            if s["song_id"] == song_id and s["key"] == key and s["error"] is None:
                return  # ready, or already being built
            self._stop_build()
            self._gen += 1
            gen = self._gen
            ready = cached_key(viz_path(song_id)) == key
            self._status = {**self._blank(), "song_id": song_id, "key": key, "ready": ready,
                            "progress": 1.0 if ready else 0.0}
        self.on_change()
        if not ready:
            self.pool.submit(self._build, gen, song_id, settings)

    def _current(self, gen: int) -> bool:
        with self.lock:
            return self._gen == gen

    def _set(self, gen: int, **patch: Any) -> None:
        with self.lock:
            if self._gen == gen:
                self._status.update(patch)
        self.on_change()

    def _build(self, gen: int, song_id: str, settings: Settings) -> None:
        try:
            self._run(gen, song_id, settings)
        except Exception as exc:  # never leave the panel waiting at 0% without a reason
            self._set(gen, error=f"Could not analyse the singer: {exc}")

    def _run(self, gen: int, song_id: str, settings: Settings) -> None:
        if not self._current(gen):
            return
        out = viz_path(song_id)
        tmp = out.with_suffix(".tmp")
        args = ["singapp.songviz", str(library.song_dir(song_id) / "vocals.wav"), str(tmp)]
        proc = child.start(args, json.dumps(settings.to_dict()))
        with self.lock:
            self._proc = proc
            if self._gen != gen:  # outdated while starting
                child.kill_tree(proc)
        assert proc.stdout is not None
        log: list[str] = []
        for line in proc.stdout:  # progress lines ("0.375"); anything else is an error report
            try:
                self._set(gen, progress=round(float(line), 3))
            except ValueError:
                log.append(line.rstrip())
        if proc.wait() != 0 or not tmp.exists():
            if self._current(gen):  # not stopped on purpose
                reason = next((x for x in reversed(log) if x.strip()), f"exit code {proc.returncode}")
                self._set(gen, error=f"Could not analyse the singer: {reason}")
            return
        tmp.replace(out)
        self._set(gen, ready=True, progress=1.0)


def main() -> None:
    """python -m singapp.songviz VOCALS.wav OUT.bin  (analysis settings as JSON on stdin;
    prints progress 0..1, one value per line)."""
    vocals_path, out = sys.argv[1], Path(sys.argv[2])
    settings = Settings()
    given = json.load(sys.stdin)
    for section in ("pitch", "view"):  # the singer's noise settings are fixed (dsp.STEM_NOISE)
        settings.update(section, given.get(section, {}))
    vocals, sr = sf.read(vocals_path, dtype="float32", always_2d=True)
    workers = max(1, min(8, (os.cpu_count() or 2) - 2))
    data = build(vocals.mean(axis=1), sr, settings, lambda f: print(f"{f:.3f}", flush=True), workers=workers)
    assert data is not None
    out.write_bytes(data)


if __name__ == "__main__":
    main()
