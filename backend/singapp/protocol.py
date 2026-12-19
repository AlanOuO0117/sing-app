"""Binary WebSocket frame format (little-endian), decoded by frontend/src/lib/stream.ts.

Header (36 bytes):
    u16  version (=2)
    u16  source     0 = microphone, 1 = original singer (isolated vocal stem)
    f64  t          engine time of the newest sample (seconds, perf_counter clock)
    f64  song_t     song position of the newest sample (NaN when no song is playing)
    f32  rms_db     level of the newest hop after noise processing
    f32  gate       1.0 when the noise gate is open (voice present), else 0.0
    u16  n_pitch    pitch points, 5 x f32 each: (dt, hz, clarity, hz2, hz3); dt <= 0 relative to t;
                    hz = lead voice, hz2 / hz3 = harmony voices; 0 = silent
    u16  n_wave     waveform columns, 3 x f32 each: (min, max, tone 0..1)
    u16  n_spec     spectrum points, f32 dBFS, log-spaced 20 Hz..20 kHz
    u16  n_sgram    spectrogram column, f32 0..1, linear 0..sgram_fmax
Body: the four arrays, in that order.
"""

from __future__ import annotations

import struct

import numpy as np

VERSION = 2
PITCH_STRIDE = 5
HEADER = struct.Struct("<HHddffHHHH")
assert HEADER.size == 36


def pack_frame(
    source: int,
    t: float,
    song_t: float,
    rms_db: float,
    gate: bool,
    pitch: np.ndarray,  # (n, 5)
    wave: np.ndarray,  # (n, 3)
    spectrum: np.ndarray,  # (n,)
    sgram: np.ndarray,  # (n,)
) -> bytes:
    head = HEADER.pack(
        VERSION,
        source,
        t,
        song_t,
        rms_db,
        1.0 if gate else 0.0,
        pitch.shape[0],
        wave.shape[0],
        spectrum.shape[0],
        sgram.shape[0],
    )
    body = b"".join(
        np.ascontiguousarray(a, dtype="<f4").tobytes() for a in (pitch, wave, spectrum, sgram)
    )
    return head + body


def unpack_frame(frame: bytes) -> dict[str, object]:
    """Inverse of `pack_frame` (used by the offline song analysis and the tests)."""
    _, source, t, song_t, rms_db, gate, n_p, n_w, n_s, n_g = HEADER.unpack_from(frame)
    body = np.frombuffer(frame, dtype="<f4", offset=HEADER.size)
    o = 0
    pitch = body[o : o + PITCH_STRIDE * n_p].reshape(-1, PITCH_STRIDE)
    o += PITCH_STRIDE * n_p
    wave = body[o : o + 3 * n_w].reshape(-1, 3)
    o += 3 * n_w
    spectrum = body[o : o + n_s]
    o += n_s
    sgram = body[o : o + n_g]
    return {"source": source, "t": t, "song_t": song_t, "rms_db": rms_db, "gate": gate > 0.5,
            "pitch": pitch, "wave": wave, "spectrum": spectrum, "sgram": sgram}
