"""Optional RNNoise stage (Xiph RNNoise via ctypes).

The shared library is looked up, in order, at:
  1. the SINGAPP_RNNOISE_LIB environment variable,
  2. backend/bin/ (rnnoise.dll, librnnoise.dll, librnnoise.so, librnnoise.dylib),
  3. the binary bundled inside the `pyrnnoise` wheel (pip install pyrnnoise).

RNNoise works on 480-sample frames at 48 kHz, on float samples in 16-bit scale.
"""

from __future__ import annotations

import ctypes
import glob
import importlib.util
import os
import sys
from pathlib import Path

import numpy as np

from .config import BACKEND_DIR

FRAME = 480
_NAMES = ("rnnoise.dll", "librnnoise.dll", "librnnoise.so", "librnnoise.dylib")


def _candidates() -> list[Path]:
    found: list[Path] = []
    env = os.environ.get("SINGAPP_RNNOISE_LIB")
    if env:
        found.append(Path(env))
    for name in _NAMES:
        found.append(BACKEND_DIR / "bin" / name)
    spec = importlib.util.find_spec("pyrnnoise")
    if spec and spec.submodule_search_locations:
        for root in spec.submodule_search_locations:
            for pattern in ("**/*rnnoise*.dll", "**/*rnnoise*.so*", "**/*rnnoise*.dylib", "**/*rnnoise*.pyd"):
                found.extend(Path(p) for p in glob.glob(os.path.join(root, pattern), recursive=True))
    return found


class _Lib:
    def __init__(self, path: Path) -> None:
        if sys.platform == "win32":
            os.add_dll_directory(str(path.parent))
        lib = ctypes.CDLL(str(path))
        lib.rnnoise_create.restype = ctypes.c_void_p
        lib.rnnoise_create.argtypes = [ctypes.c_void_p]
        lib.rnnoise_destroy.restype = None
        lib.rnnoise_destroy.argtypes = [ctypes.c_void_p]
        lib.rnnoise_process_frame.restype = ctypes.c_float
        lib.rnnoise_process_frame.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_float),
            ctypes.POINTER(ctypes.c_float),
        ]
        if hasattr(lib, "rnnoise_get_frame_size"):
            lib.rnnoise_get_frame_size.restype = ctypes.c_int
            size = lib.rnnoise_get_frame_size()
            if size != FRAME:
                raise OSError(f"unexpected RNNoise frame size {size}")
        self.lib = lib
        self.path = path


_LIB: _Lib | None = None
_ERROR: str | None = None


def load() -> tuple[_Lib | None, str | None]:
    """Load the library once. Returns (lib, error_message)."""
    global _LIB, _ERROR
    if _LIB is not None or _ERROR is not None:
        return _LIB, _ERROR
    errors = []
    for path in _candidates():
        if not path.is_file():
            continue
        try:
            _LIB = _Lib(path)
            return _LIB, None
        except (OSError, AttributeError) as exc:
            errors.append(f"{path.name}: {exc}")
    _ERROR = (
        "RNNoise library not found. Run `pip install pyrnnoise` or put rnnoise.dll in backend/bin."
        if not errors
        else "RNNoise failed to load: " + "; ".join(errors)
    )
    return None, _ERROR


def available() -> tuple[bool, str | None]:
    lib, err = load()
    return lib is not None, err


class RNNoiseStage:
    """Streaming denoiser. process() returns whatever full frames are ready, so
    output lags input by less than one 10 ms frame, sample-aligned."""

    def __init__(self) -> None:
        lib, err = load()
        if lib is None:
            raise RuntimeError(err or "RNNoise unavailable")
        self._lib = lib.lib
        self._state = self._lib.rnnoise_create(None)
        if not self._state:
            raise RuntimeError("rnnoise_create failed")
        self._pending = np.zeros(0, dtype=np.float32)
        self._in = np.zeros(FRAME, dtype=np.float32)
        self._out = np.zeros(FRAME, dtype=np.float32)
        self.vad = 0.0

    def process(self, x: np.ndarray) -> np.ndarray:
        buf = np.concatenate([self._pending, x.astype(np.float32, copy=False)])
        n_frames = len(buf) // FRAME
        out = np.empty(n_frames * FRAME, dtype=np.float32)
        in_ptr = self._in.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
        out_ptr = self._out.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
        for i in range(n_frames):
            self._in[:] = buf[i * FRAME : (i + 1) * FRAME] * 32768.0
            self.vad = float(self._lib.rnnoise_process_frame(self._state, out_ptr, in_ptr))
            out[i * FRAME : (i + 1) * FRAME] = self._out / 32768.0
        self._pending = buf[n_frames * FRAME :].copy()
        return out

    @property
    def pending(self) -> int:
        return len(self._pending)

    def close(self) -> None:
        if self._state:
            self._lib.rnnoise_destroy(self._state)
            self._state = None

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass
