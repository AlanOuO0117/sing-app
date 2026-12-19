"""Cached songs: data/library/<song_id>/{original,vocals,no_vocals}.wav + ref_pitch.npz + meta.json"""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from .config import LIBRARY_DIR

STEMS = ("original", "vocals", "no_vocals")
_SAFE_ID = re.compile(r"^[A-Za-z0-9_\-]{1,80}$")


def song_dir(song_id: str) -> Path:
    if not _SAFE_ID.match(song_id):
        raise ValueError("invalid song id")
    return LIBRARY_DIR / song_id


def is_complete(song_id: str) -> bool:
    d = song_dir(song_id)
    return (d / "meta.json").exists() and all((d / f"{s}.wav").exists() for s in STEMS) and (
        d / "ref_pitch.npz"
    ).exists()


def read_meta(song_id: str) -> dict[str, Any] | None:
    p = song_dir(song_id) / "meta.json"
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def write_meta(song_id: str, meta: dict[str, Any]) -> None:
    p = song_dir(song_id) / "meta.json"
    p.write_text(json.dumps(meta, indent=2), encoding="utf-8")


def list_songs() -> list[dict[str, Any]]:
    out = []
    for d in LIBRARY_DIR.iterdir():
        if not d.is_dir() or not _SAFE_ID.match(d.name):
            continue
        if not is_complete(d.name):
            continue
        meta = read_meta(d.name) or {}
        out.append(
            {
                "id": d.name,
                "title": meta.get("title", d.name),
                "duration": meta.get("duration", 0.0),
                "source": meta.get("source", ""),
                "created": meta.get("created", 0),
            }
        )
    out.sort(key=lambda s: s["created"], reverse=True)
    return out


def load_stems(song_id: str) -> tuple[dict[str, np.ndarray], int]:
    d = song_dir(song_id)
    stems: dict[str, np.ndarray] = {}
    sr_seen = None
    for s in STEMS:
        data, sr = sf.read(d / f"{s}.wav", dtype="float32", always_2d=True)
        if data.shape[1] == 1:
            data = np.repeat(data, 2, axis=1)
        stems[s] = np.ascontiguousarray(data[:, :2])
        sr_seen = sr
    n = min(len(a) for a in stems.values())
    return {k: v[:n] for k, v in stems.items()}, int(sr_seen or 48000)


def load_reference(song_id: str) -> dict[str, Any]:
    z = np.load(song_dir(song_id) / "ref_pitch.npz")
    midi = z["midi"].astype(float)
    return {
        "hop": float(z["hop"]),
        "t0": float(z["t0"]),
        "midi": [None if np.isnan(v) else round(float(v), 3) for v in midi],
        "notes": [[round(float(a), 4), round(float(b), 4), int(m)] for a, b, m in z["notes"]],
    }


def delete_song(song_id: str) -> None:
    d = song_dir(song_id)
    if d.exists():
        shutil.rmtree(d)
