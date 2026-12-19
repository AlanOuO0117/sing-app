"""Paths and persisted user settings."""

from __future__ import annotations

import json
import os
import threading
from dataclasses import asdict, dataclass, field, fields
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("SINGAPP_DATA_DIR", BACKEND_DIR.parent / "data")).resolve()
LIBRARY_DIR = DATA_DIR / "library"
RECORDINGS_DIR = DATA_DIR / "recordings"
DOWNLOADS_DIR = DATA_DIR / "downloads"
UPLOADS_DIR = DATA_DIR / "uploads"
SETTINGS_PATH = DATA_DIR / "settings.json"

for _d in (DATA_DIR, LIBRARY_DIR, RECORDINGS_DIR, DOWNLOADS_DIR, UPLOADS_DIR):
    _d.mkdir(parents=True, exist_ok=True)


@dataclass
class AudioSettings:
    input_device: str | None = None  # device name; None = WASAPI default
    output_device: str | None = None
    samplerate: int = 48000
    blocksize: int = 256  # 128 or 256 samples for < 10 ms buffers at 48 kHz
    exclusive_input: bool = False  # shared: other apps can use the mic too ("through app" mode forces exclusive)
    exclusive_output: bool = False  # exclusive output blocks every other app's sound
    # "auto": use the interface's ASIO driver (one duplex stream, ~15 ms mic -> headphones)
    # when mic and headphones are on the same interface; "wasapi": Windows audio only
    driver: str = "auto"
    input_channel: int = 0  # 0 = mix of inputs 1+2, 1 = input 1 only, 2 = input 2 only


@dataclass
class NoiseSettings:
    enabled: bool = True
    strength: float = 0.5  # 0..1
    highpass: bool = True
    highpass_hz: float = 80.0
    rnnoise: bool = False


@dataclass
class PitchSettings:
    # "auto": McLeod fused with harmonic salience (survives harmonies / chords)
    # "mpm" (McLeod) / "yin": monophonic only;  "salience": harmonic summation only
    algorithm: str = "auto"
    voices: int = 2  # how many simultaneous voices to track (lead + harmonies), 1..3
    fmin: float = 75.0
    fmax: float = 1200.0
    clarity: float = 0.80  # minimum periodicity to count a frame as voiced
    a4: float = 440.0


@dataclass
class ViewSettings:
    fps: int = 60
    sgram_fmax: float = 5000.0


_SECTIONS = {
    "audio": AudioSettings,
    "noise": NoiseSettings,
    "pitch": PitchSettings,
    "view": ViewSettings,
}


def _coerce(cls: type, data: dict[str, Any], base: Any = None) -> Any:
    obj = base if base is not None else cls()
    for f in fields(cls):
        if f.name not in data:
            continue
        value = data[f.name]
        current = getattr(obj, f.name)
        if value is None:
            setattr(obj, f.name, None)
        elif isinstance(current, bool):
            setattr(obj, f.name, bool(value))
        elif isinstance(current, int) and not isinstance(current, bool):
            setattr(obj, f.name, int(value))
        elif isinstance(current, float):
            setattr(obj, f.name, float(value))
        else:
            setattr(obj, f.name, value)
    return obj


@dataclass
class Settings:
    audio: AudioSettings = field(default_factory=AudioSettings)
    noise: NoiseSettings = field(default_factory=NoiseSettings)
    pitch: PitchSettings = field(default_factory=PitchSettings)
    view: ViewSettings = field(default_factory=ViewSettings)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def update(self, section: str, data: dict[str, Any]) -> None:
        cls = _SECTIONS[section]
        _coerce(cls, data, getattr(self, section))
        self.validate()

    def validate(self) -> None:
        a, n, p, v = self.audio, self.noise, self.pitch, self.view
        a.samplerate = a.samplerate if a.samplerate in (44100, 48000, 96000) else 48000
        a.blocksize = a.blocksize if a.blocksize in (64, 128, 256, 512, 1024) else 256
        a.driver = a.driver if a.driver in ("auto", "wasapi") else "auto"
        a.input_channel = a.input_channel if a.input_channel in (0, 1, 2) else 0
        n.strength = min(1.0, max(0.0, n.strength))
        n.highpass_hz = min(200.0, max(20.0, n.highpass_hz))
        p.algorithm = p.algorithm if p.algorithm in ("auto", "mpm", "yin", "salience") else "auto"
        p.voices = min(3, max(1, p.voices))
        p.fmin = min(400.0, max(40.0, p.fmin))
        p.fmax = min(2000.0, max(p.fmin * 2.0, p.fmax))
        p.clarity = min(0.99, max(0.3, p.clarity))
        p.a4 = min(466.0, max(415.0, p.a4))
        v.fps = v.fps if v.fps in (30, 60, 90, 120) else 60
        v.sgram_fmax = min(12000.0, max(1500.0, v.sgram_fmax))


_lock = threading.Lock()


def load_settings() -> Settings:
    s = Settings()
    if SETTINGS_PATH.exists():
        try:
            raw = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
            for name, cls in _SECTIONS.items():
                if isinstance(raw.get(name), dict):
                    _coerce(cls, raw[name], getattr(s, name))
            # settings saved before harmony support: move them to the new default detector
            if isinstance(raw.get("pitch"), dict) and "voices" not in raw["pitch"]:
                s.pitch.algorithm = "auto"
        except (OSError, ValueError, TypeError):
            pass
    s.validate()
    return s


def save_settings(s: Settings) -> None:
    with _lock:
        tmp = SETTINGS_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(s.to_dict(), indent=2), encoding="utf-8")
        tmp.replace(SETTINGS_PATH)
