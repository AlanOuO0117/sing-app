import json
import struct
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from singapp.config import Settings  # noqa: E402
from singapp.songviz import build, cache_key  # noqa: E402

SR = 48000


def _decode(data: bytes) -> tuple[dict, dict[str, np.ndarray]]:
    """Mirror of frontend/src/lib/feeds.ts `decodeSongViz`."""
    (n,) = struct.unpack_from("<I", data)
    head = json.loads(data[4 : 4 + n])
    arrays, o = {}, 4 + n
    for name, dtype, shape in head["arrays"]:
        count = int(np.prod(shape))
        arrays[name] = np.frombuffer(data, dtype=dtype, count=count, offset=o).reshape(shape)
        o += count * np.dtype(dtype).itemsize
    assert o == len(data)
    return head, arrays


def _sung_note(f0: float, seconds: float) -> np.ndarray:
    t = np.arange(int(SR * seconds)) / SR
    x = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 6)) * 0.2
    x[: SR // 2] = 0.0  # half a second of silence first
    return x.astype(np.float32)


def test_build_covers_the_song_on_its_own_timeline() -> None:
    x = _sung_note(220.0, 3.0)
    head, a = _decode(build(x, SR, Settings()))
    assert head["key"] == cache_key(Settings())
    assert abs(head["hop_rate"] - 240.0) < 1e-9 and abs(head["frame_rate"] - 60.0) < 1e-9
    hops, frames = len(a["pitch"]), len(a["sgram"])
    assert abs(hops / head["hop_rate"] - 3.0) < 0.05 and abs(frames / head["frame_rate"] - 3.0) < 0.05
    assert a["wave"].shape == (hops, 3) and a["spectrum"].dtype == np.uint8

    def hz_at(t: float) -> float:
        return float(a["pitch"][int(round((t - head["hop_t0"]) * head["hop_rate"])), 0])

    assert hz_at(0.3) == 0.0  # silence: unvoiced
    assert abs(1200 * np.log2(hz_at(2.0) / 220.0)) < 15  # the sung note, at its song time


def test_build_stops_when_cancelled() -> None:
    assert build(_sung_note(220.0, 2.0), SR, Settings(), cancelled=lambda: True) is None


def test_cache_key_follows_analysis_settings() -> None:
    s = Settings()
    k = cache_key(s)
    s.view.sgram_fmax = 8000
    assert cache_key(s) != k


def test_parallel_chunks_match_one_pass() -> None:
    """Chunks start on the frame grid after a warm-up, so they line up with a single pass."""
    t = np.arange(SR * 8) / SR
    f0 = 220 * 2 ** (np.round(np.sin(2 * np.pi * 0.25 * t) * 4) / 12)  # a melody of held notes
    x = (sum(np.sin(np.cumsum(2 * np.pi * f0 * k / SR)) / k for k in range(1, 6)) * 0.2).astype(np.float32)
    _, one = _decode(build(x, SR, Settings()))
    _, par = _decode(build(x, SR, Settings(), workers=3))
    for name in ("pitch", "wave", "spectrum", "sgram"):
        assert one[name].shape == par[name].shape, name
    a, b = one["pitch"][:, 0], par["pitch"][:, 0]
    both = (a > 0) & (b > 0)
    assert both.mean() > 0.8
    assert np.mean(np.abs(1200 * np.log2(a[both] / b[both])) < 20) > 0.98
