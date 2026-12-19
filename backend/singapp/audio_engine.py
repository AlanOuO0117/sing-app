"""WASAPI audio I/O: low-latency mic capture, stem playback with a 3-mode mixer,
recording, and the analysis thread that feeds the WebSocket."""

from __future__ import annotations

import csv
import functools
import math
import os
import queue
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

# sounddevice ships a PortAudio build with ASIO; it must be chosen before the import.
os.environ.setdefault("SD_ENABLE_ASIO", "1")
import sounddevice as sd  # noqa: E402
import soundfile as sf
from scipy.signal import resample_poly

from . import rnnoise
from .config import RECORDINGS_DIR, Settings
from .fx import AudioFifo, FxEngine
from .live_analysis import LiveAnalysis
from .mictest import MicTest

MIX_MODES = ("full", "karaoke", "study")
# Track order inside Player.tracks
_ORIG, _VOC, _INST = 0, 1, 2
_TARGETS = {
    "full": np.array([1.0, 0.0, 0.0]),
    "karaoke": np.array([0.0, 0.0, 1.0]),
    "study": np.array([0.0, 1.0, 0.0]),
}


# ---------------------------------------------------------------- devices
def hostapi() -> tuple[int, str]:
    for i, h in enumerate(sd.query_hostapis()):
        if "WASAPI" in h["name"]:
            return i, h["name"]
    default_in = sd.default.device[0]
    idx = sd.query_devices(default_in)["hostapi"] if default_in is not None and default_in >= 0 else 0
    return idx, sd.query_hostapis(idx)["name"]


def list_devices() -> dict[str, Any]:
    ha, name = hostapi()
    info = sd.query_hostapis(ha)
    inputs, outputs = [], []
    for d in sd.query_devices():
        if d["hostapi"] != ha:
            continue
        entry = {
            "index": d["index"],
            "name": d["name"],
            "default_samplerate": d["default_samplerate"],
        }
        if d["max_input_channels"] > 0:
            inputs.append({**entry, "channels": d["max_input_channels"], "default": d["index"] == info["default_input_device"]})
        if d["max_output_channels"] > 0:
            outputs.append({**entry, "channels": d["max_output_channels"], "default": d["index"] == info["default_output_device"]})
    return {"hostapi": name, "inputs": inputs, "outputs": outputs}


def find_asio(wasapi_name: str | None) -> int | None:
    """The ASIO driver of the interface behind a Windows device name, if there is one.

    ASIO devices are named after the maker ("Focusrite USB ASIO"); the Windows
    endpoint carries the same maker ("Analogue 1 + 2 (2- Focusrite USB Audio)")."""
    if not wasapi_name:
        return None
    low = wasapi_name.lower()
    for i, h in enumerate(sd.query_hostapis()):
        if h["name"] != "ASIO":
            continue
        for idx in h["devices"]:
            d = sd.query_devices(idx)
            brand = d["name"].split()[0].lower()
            if len(brand) >= 4 and brand in low and d["max_input_channels"] > 0 and d["max_output_channels"] >= 2:
                return int(idx)
    return None


def find_virtual_cable(name: str | None = None) -> int | None:
    """The output device Discord hears through: the named one, else VB-Audio's cable."""
    ha, _ = hostapi()
    outs = [d for d in sd.query_devices() if d["hostapi"] == ha and d["max_output_channels"] > 0]
    if name:
        for d in outs:
            if d["name"] == name:
                return int(d["index"])
        return None
    for d in outs:
        low = d["name"].lower()
        if "vb-audio" in low or "cable input" in low:
            return int(d["index"])
    return None


def find_cable_return(send_name: str) -> int | None:
    """The recording side of the cable Discord listens to: "CABLE Output (VB-Audio
    Virtual Cable)" for "CABLE Input (VB-Audio Virtual Cable)" (the shared part in
    brackets; Windows may translate the rest)."""
    if "(" not in send_name:
        return None
    tag = send_name[send_name.rfind("(") :]
    ha, _ = hostapi()
    for d in sd.query_devices():
        if d["hostapi"] == ha and d["max_input_channels"] > 0 and tag in d["name"]:
            return int(d["index"])
    return None


def _resolve(name: str | None, kind: str) -> int | None:
    ha, _ = hostapi()
    info = sd.query_hostapis(ha)
    key = "max_input_channels" if kind == "input" else "max_output_channels"
    if name:
        for d in sd.query_devices():
            if d["hostapi"] == ha and d["name"] == name and d[key] > 0:
                return int(d["index"])
    dflt = info["default_input_device" if kind == "input" else "default_output_device"]
    return int(dflt) if dflt is not None and dflt >= 0 else None


# ---------------------------------------------------------------- player
class Player:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.song_id: str | None = None
        self.title: str | None = None
        self.tracks: np.ndarray | None = None  # (3, n, 2) float32
        self.n = 0
        self.sr = 48000
        self.pos = 0
        self.playing = False
        self.mode = "full"
        self.volume = 0.9
        self.gains = _TARGETS["full"].copy()
        self.anchor_time: float | None = None
        self.anchor_pos = 0.0
        self.ref_rev = 0  # bumped when the song's reference pitch is re-analysed

    def load(self, song_id: str, title: str, stems: dict[str, np.ndarray], song_sr: int, out_sr: int) -> None:
        arrs = [stems["original"], stems["vocals"], stems["no_vocals"]]
        if song_sr != out_sr:
            g = math.gcd(song_sr, out_sr)
            arrs = [resample_poly(a, out_sr // g, song_sr // g, axis=0).astype(np.float32) for a in arrs]
        n = min(len(a) for a in arrs)
        tracks = np.stack([a[:n] for a in arrs]).astype(np.float32)
        with self.lock:
            self.song_id, self.title = song_id, title
            self.tracks, self.n, self.sr = tracks, n, out_sr
            self.pos, self.playing, self.anchor_time = 0, False, None

    def unload(self) -> None:
        with self.lock:
            self.song_id = self.title = None
            self.tracks, self.n, self.pos, self.playing = None, 0, 0, False

    @property
    def duration(self) -> float:
        return self.n / self.sr if self.n else 0.0

    @property
    def position(self) -> float:
        return self.pos / self.sr if self.n else 0.0

    def set_playing(self, playing: bool) -> None:
        with self.lock:
            if self.tracks is None:
                return
            if playing and self.pos >= self.n:
                self.pos = 0
            self.playing = playing
            if not playing:
                self.anchor_time = None

    def seek(self, seconds: float) -> None:
        with self.lock:
            if self.tracks is None:
                return
            self.pos = int(min(max(0.0, seconds), self.duration) * self.sr)
            self.anchor_time = None

    def song_time_at(self, t: float) -> float:
        at = self.anchor_time
        if not self.playing or at is None:
            return math.nan
        return max(0.0, self.anchor_pos + (t - at))

    def render(self, frames: int, dac_time: float) -> np.ndarray:
        out = np.zeros((frames, 2), dtype=np.float32)
        with self.lock:
            if self.tracks is None or not self.playing:
                return out
            start = self.pos
            end = min(start + frames, self.n)
            k = end - start
            target = _TARGETS[self.mode]
            if not np.array_equal(self.gains, target):
                ramp = np.linspace(self.gains, target, k, dtype=np.float32) if k > 1 else target[None, :].astype(np.float32)
                self.gains = target.copy()
            else:
                ramp = np.broadcast_to(target.astype(np.float32), (k, 3))
            seg = self.tracks[:, start:end, :]
            out[:k] = (
                seg[_ORIG] * ramp[:, _ORIG, None] + seg[_VOC] * ramp[:, _VOC, None] + seg[_INST] * ramp[:, _INST, None]
            ) * self.volume
            self.anchor_time = dac_time
            self.anchor_pos = start / self.sr
            self.pos = end
            if end >= self.n:
                self.playing = False
                self.anchor_time = None
            return out

    def state(self) -> dict[str, Any]:
        return {
            "song_id": self.song_id,
            "title": self.title,
            "duration": self.duration,
            "position": self.position,
            "playing": self.playing,
            "mode": self.mode,
            "volume": self.volume,
            "ref_rev": self.ref_rev,
        }


# ---------------------------------------------------------------- recorder
class Recorder:
    """Writes the takes on a worker thread: the raw mic (dry), optionally the voice
    with effects and a full mix with the song, plus the pitch track as CSV."""

    def __init__(self) -> None:
        self.active = False
        self.fx_active = False
        self.mix_active = False
        self.path: Path | None = None
        self.files: list[Path] = []
        self.started_at: float | None = None
        self._q: queue.Queue = queue.Queue()
        self._thread: threading.Thread | None = None

    def start(self, sr: int, fx: bool = False, mix: bool = False) -> Path:
        if self.active:
            return self.path  # type: ignore[return-value]
        stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
        self.path = RECORDINGS_DIR / f"take_{stamp}.wav"
        wav = sf.SoundFile(self.path, "w", samplerate=sr, channels=1, subtype="PCM_24")
        self.files = [self.path]
        wav_fx = wav_mix = None
        if fx:
            p = RECORDINGS_DIR / f"take_{stamp}_fx.wav"
            wav_fx = sf.SoundFile(p, "w", samplerate=sr, channels=2, subtype="PCM_24")
            self.files.append(p)
        if mix:
            p = RECORDINGS_DIR / f"take_{stamp}_mix.wav"
            wav_mix = sf.SoundFile(p, "w", samplerate=sr, channels=2, subtype="PCM_24")
            self.files.append(p)
        csv_file = open(self.path.with_suffix(".pitch.csv"), "w", newline="", encoding="utf-8")
        writer = csv.writer(csv_file)
        writer.writerow(["time_s", "hz", "midi", "clarity"])
        self._q = queue.Queue()
        t0 = time.perf_counter()

        def run() -> None:
            while True:
                item = self._q.get()
                if item is None:
                    break
                kind, data = item
                if kind == "a":
                    wav.write(data)
                elif kind == "f" and wav_fx is not None:
                    wav_fx.write(data)
                elif kind == "m" and wav_mix is not None:
                    wav_mix.write(data)
                elif kind == "p":
                    t, hz, clarity = data
                    midi = "" if hz <= 0 else f"{69 + 12 * math.log2(hz / 440.0):.3f}"
                    writer.writerow([f"{t - t0:.4f}", f"{hz:.2f}", midi, f"{clarity:.3f}"])
            wav.close()
            for w in (wav_fx, wav_mix):
                if w is not None:
                    w.close()
            csv_file.close()

        self._thread = threading.Thread(target=run, name="recorder", daemon=True)
        self._thread.start()
        self.started_at = time.time()
        self.fx_active, self.mix_active = fx, mix
        self.active = True
        return self.path

    def write_audio(self, x: np.ndarray) -> None:
        if self.active:
            self._q.put(("a", x.copy()))

    def write_fx(self, x: np.ndarray) -> None:
        if self.active and self.fx_active:
            self._q.put(("f", x.copy()))

    def write_mix(self, x: np.ndarray) -> None:
        if self.active and self.mix_active:
            self._q.put(("m", x.copy()))

    def write_pitch(self, t: float, hz: float, clarity: float) -> None:
        if self.active:
            self._q.put(("p", (t, hz, clarity)))

    def stop(self) -> Path | None:
        if not self.active:
            return None
        self.active = False
        self.fx_active = self.mix_active = False
        self._q.put(None)
        if self._thread:
            self._thread.join(timeout=5)
        self.started_at = None
        return self.path

    def state(self) -> dict[str, Any]:
        return {
            "active": self.active,
            "path": str(self.path) if self.path else None,
            "files": [str(p) for p in self.files],
            "started_at": self.started_at,
        }


# ---------------------------------------------------------------- engine
def _on_ctl(fn: Callable) -> Callable:
    """Run on the engine's audio-control thread.

    PortAudio's WASAPI backend can only open and start streams on the thread
    that initialized it (COM apartment). FastAPI handlers and the separation
    worker run on other threads, so every stream operation is marshalled here.
    """

    @functools.wraps(fn)
    def wrapper(self: "AudioEngine", *args: Any, **kwargs: Any) -> Any:
        if threading.get_ident() == self._ctl_ident:
            return fn(self, *args, **kwargs)
        return self._ctl.submit(fn, self, *args, **kwargs).result()

    return wrapper


class AudioEngine:
    def __init__(
        self,
        settings: Settings,
        emit_frame: Callable[[bytes], None],
        emit_state: Callable[[], None],
    ) -> None:
        self.settings = settings
        self.emit_frame = emit_frame
        self.emit_state = emit_state
        self.player = Player()
        self.recorder = Recorder()
        self.q: queue.Queue = queue.Queue(maxsize=512)
        self.in_stream: sd.InputStream | None = None
        self.out_stream: sd.OutputStream | None = None
        self.in_info: dict[str, Any] = {}
        self.out_info: dict[str, Any] = {}
        self.in_error: str | None = None
        self.out_error: str | None = None
        self.in_lat_extra = 0.0
        self.out_latency = 0.0
        self.xruns = 0
        self.late = 0  # headphone callbacks that came a buffer late: each one is an audible click
        self._last_cb = 0.0
        self.dropped = 0
        self.recoveries = 0
        self.restarts = 0  # set by the server from SINGAPP_RESTARTS
        self._last_in = 0.0
        self._last_out = 0.0
        self.sr = settings.audio.samplerate
        # live analysis of the microphone only, in its own process: the singer is analysed
        # per song, ahead of time (songviz)
        self.analyzer = LiveAnalysis(self.sr, settings, emit_frame, on_pitch=self._on_pitch, on_calibrated=emit_state)
        # vocal effects: the headphone chain runs inside the audio callback; the full
        # chain (with Noise Suppression) for Discord + recordings runs on a worker
        self.fx = FxEngine()
        self.duplex = False  # True: one ASIO stream carries mic in + headphones out
        self.asio_error: str | None = None
        self._fxq: queue.Queue = queue.Queue(maxsize=512)
        self.fx_dropped = 0
        self.dc_stream: sd.OutputStream | None = None
        self.dc_info: dict[str, Any] = {}
        self.dc_error: str | None = None
        self.cable_rec: sd.InputStream | None = None  # the mic test listening to the cable's far end
        self._last_dc = 0.0
        self._retry_at = {"input": 0.0, "output": 0.0, "discord": 0.0}
        self.visuals_active = True  # False while the window is hidden: skip analysis
        self._meter = {"in_peak": 0.0, "in_sq": 0.0, "in_n": 0, "out_peak": 0.0}
        self.clip_until = 0.0
        self._in_energy = np.zeros(2)  # recent energy of inputs 1 and 2 (see _mono)
        self.mictest = MicTest()
        self._make_fx(self.sr)
        self._stop = threading.Event()
        self._io_lock = threading.RLock()
        self._thread = threading.Thread(target=self._dsp_loop, name="dsp", daemon=True)
        self._ctl = ThreadPoolExecutor(max_workers=1, thread_name_prefix="audio-ctl")
        self._hostapi_name = ""
        self._ctl_ident = self._ctl.submit(self._init_portaudio).result()

    def _init_portaudio(self) -> int:
        self._reinit_portaudio()
        return threading.get_ident()

    def _reinit_portaudio(self) -> None:
        """Make PortAudio read the device list from Windows again. It only reads it
        when it starts, so a Scarlett that was asleep or unplugged at that moment
        stays missing until this runs. Every open stream becomes invalid: close
        them all first. Runs on the audio-ctl thread only."""
        self._close_cable_rec()
        sd._terminate()
        sd._initialize()
        self._hostapi_name = hostapi()[1]

    # ------------------------------------------------ lifecycle
    @_on_ctl
    def start(self) -> None:
        self._thread.start()
        threading.Thread(target=self._fx_loop, name="fx-full", daemon=True).start()
        self.open_all()
        threading.Thread(target=self._watchdog, name="audio-watchdog", daemon=True).start()

    @_on_ctl
    def open_all(self) -> None:
        """Mic, headphones (effects + song) and the Discord send: always on."""
        self.open_input()
        self.open_output()
        if self.fx.s["discord"]["send"]:
            self.open_discord()
        else:
            self.close_discord()

    # ------------------------------------------------ stall recovery
    STALL_S = 1.5
    RETRY_S = 3.0

    def _watchdog(self) -> None:
        """WASAPI streams can silently stop calling back when Windows invalidates a
        device (driver reset, default-device change, sleep). Reopen them. Streams
        that could not open at all (Scarlett unplugged or asleep at login) are
        retried every few seconds until the device shows up."""
        while not self._stop.wait(0.5):
            now = time.perf_counter()
            if self.in_stream is not None and now - self._last_in > self.STALL_S:
                self._last_in = now
                self._ctl.submit(self._recover, "input")
            if self.out_stream is not None and now - self._last_out > self.STALL_S:
                self._last_out = now
                self._ctl.submit(self._recover, "output")
            if self.dc_stream is not None and now - self._last_dc > self.STALL_S:
                self._last_dc = now
                self._ctl.submit(self._recover, "discord")
            wanted = {
                "input": self.in_stream is None,
                "output": self.out_stream is None,
                "discord": self.dc_stream is None and self.fx.s["discord"]["send"],
            }
            for kind, missing in wanted.items():
                if missing and now >= self._retry_at[kind]:
                    self._retry_at[kind] = now + self.RETRY_S
                    self._ctl.submit(self._retry_open, kind)

    def _retry_open(self, kind: str) -> None:
        try:
            if kind == "input" and self.in_stream is None:
                # Refresh PortAudio's device list (the Scarlett may have just appeared).
                # That invalidates every open stream, so close them first.
                with self._io_lock:
                    self.close_output()
                    self.close_discord()
                    self._reinit_portaudio()
                    self.open_all()
            elif kind == "output" and self.out_stream is None:
                self.open_output()
            elif kind == "discord" and self.dc_stream is None and self.fx.s["discord"]["send"]:
                self.open_discord()
            else:
                return
        except Exception as exc:
            print(f"[audio] {kind} retry failed: {exc!r}")
        self.emit_state()

    def _recover(self, kind: str) -> None:
        if kind == "output" and self.duplex:
            return  # the ASIO stream is recovered through its input side
        print(f"[audio] {kind} stream stalled, reopening")
        self.recoveries += 1
        try:
            if kind == "input":
                self.open_input()
                self.open_output()
            elif kind == "output":
                self.close_output()
                self.open_output()
            else:
                self.close_discord()
                self.open_discord()
        except Exception as exc:  # keep the watchdog alive
            print(f"[audio] {kind} recovery failed: {exc!r}")
        self.emit_state()

    @_on_ctl
    def shutdown(self) -> None:
        self._stop.set()
        self.analyzer.close()
        self.recorder.stop()
        self._close_cable_rec()
        self.close_input()
        self.close_output()
        self.close_discord()

    @_on_ctl
    def restart(self) -> None:
        """Close every stream, re-read the device list from Windows, reopen."""
        with self._io_lock:
            self.close_input()
            self.close_output()
            self.close_discord()
            self._reinit_portaudio()
            self.analyzer.set_rate(self.sr)
            self.open_all()
        self.emit_state()

    @_on_ctl
    def rescan(self) -> dict[str, Any]:
        """'Find devices again': restart with a fresh device list and return it."""
        self.restart()
        return list_devices()

    # ------------------------------------------------ streams
    def _wasapi(self, exclusive: bool) -> Any:
        _, name = hostapi()
        if "WASAPI" not in name:
            return None
        if exclusive:
            return sd.WasapiSettings(exclusive=True)
        try:
            return sd.WasapiSettings(exclusive=False, auto_convert=True)
        except TypeError:  # sounddevice < 0.4.6
            return sd.WasapiSettings(exclusive=False)

    def _device_name(self, name: str | None, kind: str) -> str | None:
        idx = _resolve(name, kind)
        return sd.query_devices(idx)["name"] if idx is not None else None

    def _try_duplex(self) -> bool:
        """Mic and headphones on the same interface with an ASIO driver: run them as
        one ASIO stream. Mic -> effects -> headphones then takes ~15 ms instead of
        ~50 ms through Windows audio, so the effects sit right on the Direct Monitor
        voice. Other apps keep using the interface through Windows as usual."""
        a = self.settings.audio
        self.asio_error = None
        if a.driver != "auto":
            return False
        asio = find_asio(self._device_name(a.input_device, "input"))
        if asio is None or find_asio(self._device_name(a.output_device, "output")) != asio:
            return False
        dev = sd.query_devices(asio)
        rate = int(dev["default_samplerate"]) or a.samplerate  # ASIO follows the interface's clock
        ch_in = min(2, dev["max_input_channels"])
        try:
            stream = sd.Stream(
                device=(asio, asio),
                samplerate=rate,
                # our own buffer size, not the driver's: Focusrite Control can set its
                # buffer as low as 16 samples, far too short for a Python callback (it
                # then misses most of its turns: constant crackling). 256 samples ≈ 5.3 ms
                # per buffer, ~15 ms mic -> headphones.
                blocksize=a.blocksize,
                channels=(ch_in, 2),
                dtype="float32",
                latency=a.blocksize / rate,
                callback=self._duplex_cb,
            )
        except Exception as exc:  # e.g. another app holds the ASIO driver
            self.asio_error = f"ASIO unavailable ({exc}); using Windows audio"
            return False
        self.close_output()
        self._set_rate(rate)
        now = time.perf_counter()
        self._last_in = self._last_out = now
        try:
            stream.start()
        except Exception as exc:
            stream.close()
            self.asio_error = f"ASIO failed to start ({exc}); using Windows audio"
            return False
        lat_in, lat_out = (float(v) for v in stream.latency)
        self.in_stream = self.out_stream = stream
        self.duplex = True
        self.in_lat_extra = lat_in
        self.out_latency = lat_out
        self.in_info = {
            "device": dev["name"],
            "mode": "ASIO",
            "channels": ch_in,
            "samplerate": rate,
            "latency_ms": lat_in * 1000.0,
            "fallback_reason": None,
            "rate_note": None,
        }
        self.out_info = {"device": dev["name"], "mode": "ASIO", "latency_ms": lat_out * 1000.0}
        self.in_error = self.out_error = None
        return True

    @_on_ctl
    def open_input(self) -> None:
        with self._io_lock:
            self.close_input()
            if self._try_duplex():
                return
            a = self.settings.audio
            idx = _resolve(a.input_device, "input")
            if idx is None:
                self.in_error = "No input device found"
                return
            dev = sd.query_devices(idx)
            channel_opts = [c for c in (min(2, dev["max_input_channels"]), 1) if c >= 1]
            channel_opts = list(dict.fromkeys(channel_opts))
            native = int(dev["default_samplerate"])
            # Exclusive mode can't resample: retry at the device's own clock rate.
            exclusive = self.exclusive_input
            attempts = []
            if exclusive:
                attempts += [("exclusive", a.samplerate, ch) for ch in channel_opts]
                if native != a.samplerate and native in (44100, 48000, 96000):
                    attempts += [("exclusive", native, ch) for ch in channel_opts]
            # shared: the device's own rate first, so Windows doesn't resample (adds delay)
            rates = [native] if native in (44100, 48000, 96000) else []
            attempts += [("shared", r, ch) for r in dict.fromkeys(rates + [a.samplerate]) for ch in channel_opts]
            errors = []
            for mode, rate, ch in attempts:
                try:
                    stream = sd.InputStream(
                        device=idx,
                        samplerate=rate,
                        blocksize=a.blocksize,
                        channels=ch,
                        dtype="float32",
                        latency="low",
                        callback=self._in_cb,
                        extra_settings=self._wasapi(mode == "exclusive"),
                    )
                    self._set_rate(rate)
                    self._last_in = time.perf_counter()
                    stream.start()
                except Exception as exc:  # PortAudioError, ValueError
                    errors.append(f"{mode} {rate} Hz/{ch}ch: {exc}")
                    continue
                self.in_stream = stream
                self.in_lat_extra = max(0.0, float(stream.latency) - a.blocksize / rate)
                self.in_info = {
                    "device": dev["name"],
                    "mode": mode,
                    "channels": ch,
                    "samplerate": rate,
                    "latency_ms": float(stream.latency) * 1000.0,
                    "fallback_reason": errors[-1] if errors and mode == "shared" and exclusive else None,
                    "rate_note": f"Exclusive mode runs at the device clock ({rate} Hz)" if rate != a.samplerate else None,
                }
                self.in_error = None
                return
            self.in_error = "Could not open input: " + " | ".join(errors[-3:])

    @property
    def exclusive_input(self) -> bool:
        """Shared by default so other apps can use the mic too; exclusive when the
        user asked for it, or in "Everything through app" mode, where every ms counts."""
        return self.settings.audio.exclusive_input or self.fx.s["monitor_mode"] == "app"

    def _make_fx(self, rate: int) -> None:
        bs = self.settings.audio.blocksize
        self.fx.rebuild(rate)
        self.mon_q = AudioFifo(rate, target=max(bs, 128))  # input -> headphones (Windows audio path)
        # Discord runs on the virtual cable's clock: ~45 ms of slack + drift following
        self.dc_q = AudioFifo(rate * 2, target=2048)  # voice -> Discord
        self.dc_song_q = AudioFifo(rate * 2, target=2048)  # song -> Discord
        self.mixsong_q = AudioFifo(rate * 2, target=2048)  # song -> mix recording

    def _set_rate(self, rate: int) -> None:
        """Switch the engine clock (analysis + playback + effects) to the mic's rate."""
        if rate == self.sr:
            return
        self.close_output()
        self.close_discord()
        self.sr = rate
        self.analyzer.set_rate(rate)
        self._make_fx(rate)
        p = self.player
        if p.tracks is not None and p.sr != rate:
            g = math.gcd(p.sr, rate)
            with p.lock:
                p.tracks = resample_poly(p.tracks, rate // g, p.sr // g, axis=1).astype(np.float32)
                p.pos = int(p.pos * rate / p.sr)
                p.n = p.tracks.shape[1]
                p.sr = rate
                p.playing = False

    def _close_duplex(self) -> None:
        stream = self.in_stream
        self.in_stream = self.out_stream = None
        self.duplex = False
        self.in_info, self.out_info = {}, {}
        if stream is not None:
            try:
                stream.abort()
                stream.close()
            except Exception:
                pass

    @_on_ctl
    def close_input(self) -> None:
        with self._io_lock:
            if self.duplex:
                self._close_duplex()
                return
            if self.in_stream is not None:
                try:
                    self.in_stream.abort()
                    self.in_stream.close()
                except Exception:
                    pass
                self.in_stream = None
                self.in_info = {}

    @_on_ctl
    def open_output(self) -> None:
        with self._io_lock:
            if self.out_stream is not None or self.duplex:
                return
            a = self.settings.audio
            idx = _resolve(a.output_device, "output")
            if idx is None:
                self.out_error = "No output device found"
                return
            dev = sd.query_devices(idx)
            modes = (["exclusive"] if a.exclusive_output else []) + ["shared"]
            errors = []
            for mode in modes:
                try:
                    stream = sd.OutputStream(
                        device=idx,
                        samplerate=self.sr,
                        blocksize=a.blocksize,
                        channels=2,
                        dtype="float32",
                        latency="low",
                        callback=self._out_cb,
                        extra_settings=self._wasapi(mode == "exclusive"),
                    )
                    self._last_out = time.perf_counter()
                    stream.start()
                except Exception as exc:
                    errors.append(f"{mode}: {exc}")
                    continue
                self.out_stream = stream
                self.out_latency = float(stream.latency)
                self.out_info = {"device": dev["name"], "mode": mode, "latency_ms": self.out_latency * 1000.0}
                self.out_error = None
                return
            self.out_error = "Could not open output: " + " | ".join(errors[-2:])

    @_on_ctl
    def close_output(self) -> None:
        with self._io_lock:
            if self.duplex:  # one stream: closing the headphones closes the mic too
                self._close_duplex()
                return
            if self.out_stream is not None:
                try:
                    self.out_stream.abort()
                    self.out_stream.close()
                except Exception:
                    pass
                self.out_stream = None
                self.out_info = {}

    @_on_ctl
    def open_discord(self) -> None:
        """Send voice + effects into the virtual cable that Discord uses as its mic."""
        with self._io_lock:
            if self.dc_stream is not None:
                return
            d = self.fx.s["discord"]
            idx = find_virtual_cable(d["device"])
            if idx is None:
                self.dc_error = (
                    f"Can't find {d['device']!r}" if d["device"] else "VB-Audio Virtual Cable not found. Install it from vb-audio.com"
                )
                return
            dev = sd.query_devices(idx)
            try:
                stream = sd.OutputStream(
                    device=idx,
                    samplerate=self.sr,
                    blocksize=1024,
                    channels=2,
                    dtype="float32",
                    # ~100 ms of buffer in Windows. "low" gives 22 ms, and this Python callback
                    # waits up to ~65 ms for the GIL while the other audio threads work: each
                    # miss was a few ms of silence, a click in Discord. Delay matters little
                    # here (Discord adds its own), so the buffer covers the worst wait.
                    latency=0.08,
                    callback=self._dc_cb,
                    extra_settings=self._wasapi(False),
                )
                self.dc_q.clear()
                self.dc_song_q.clear()
                self._last_dc = time.perf_counter()
                stream.start()
            except Exception as exc:
                self.dc_error = f"Could not open {dev['name']}: {exc}"
                return
            self.dc_stream = stream
            self.dc_info = {"device": dev["name"], "mode": "shared", "latency_ms": float(stream.latency) * 1000.0}
            self.dc_error = None

    @_on_ctl
    def close_discord(self) -> None:
        with self._io_lock:
            if self.dc_stream is not None:
                try:
                    self.dc_stream.abort()
                    self.dc_stream.close()
                except Exception:
                    pass
                self.dc_stream = None
                self.dc_info = {}
            if not self.fx.s["discord"]["send"]:
                self.dc_error = None

    @_on_ctl
    def apply_fx_routing(self, mode_changed: bool) -> None:
        """After an effects-settings change: reopen what the new routing needs."""
        if mode_changed:  # "Everything through app" switches the mic to exclusive mode
            self.open_input()
            self.open_output()
        self.mon_q.clear()
        if self.fx.s["discord"]["send"]:
            self.open_discord()
        else:
            self.close_discord()

    @_on_ctl
    def set_discord_device(self) -> None:
        self.close_discord()
        if self.fx.s["discord"]["send"]:
            self.open_discord()

    # ------------------------------------------------ callbacks (audio threads)
    def _mono(self, indata: np.ndarray) -> np.ndarray:
        if indata.shape[1] == 1:
            return indata[:, 0].copy()
        ch = self.settings.audio.input_channel
        if ch in (1, 2):
            return indata[:, ch - 1].copy()
        # Inputs 1 + 2: weight each input by its share of the recent energy (~0.3 s).
        # A mic on one input keeps its full level (a plain average halved it, -6 dB);
        # two mics in use, or silence, mix evenly.
        two = indata[:, :2]
        self._in_energy = self._in_energy * 0.98 + np.einsum("ij,ij->j", two, two)
        w = (self._in_energy + 1e-6) / (self._in_energy.sum() + 2e-6)
        return (two @ w.astype(np.float32)).astype(np.float32)

    def _mic_block(self, indata: np.ndarray, now: float) -> np.ndarray:
        """Everything one mic block needs, on the audio thread. Returns what the
        headphones should play from the voice: effects only (Direct Monitor mode)
        or voice + effects ("Everything through app")."""
        frames = len(indata)
        x = self._mono(indata)
        m = self._meter
        peak = float(np.abs(indata).max()) if frames else 0.0
        m["in_peak"] = max(m["in_peak"], peak)
        m["in_sq"] += float(np.dot(x, x))
        m["in_n"] += frames
        if peak >= 0.98:  # the Scarlett's converter is at (or near) full scale
            self.clip_until = now + 2.0
        if self.recorder.active:
            self.recorder.write_audio(x)
        res = None
        try:
            res = self.fx.process_monitor(x)
        except Exception as exc:  # never let an effect kill the mic stream
            print(f"[fx] effects error: {exc!r}")
            self.fx.kill(f"Effects stopped after an error: {exc}")
        if res is None:  # effects unavailable: the plain voice still goes out
            full = np.repeat(x[:, None], 2, axis=1).astype(np.float32)
            wet = np.zeros_like(full)
        else:
            full, wet = res
        try:  # Discord + recordings get the full chain on the worker thread
            self._fxq.put_nowait(x)
        except queue.Full:
            self.fx_dropped += 1
        if self.visuals_active or self.recorder.active:
            t_end = now - self.in_lat_extra
            try:
                self.q.put_nowait((x, t_end, self.player.song_time_at(t_end)))
            except queue.Full:
                self.dropped += 1
        return full if self.fx.s["monitor_mode"] == "app" else wet

    def _mix_out(self, song: np.ndarray, voice: np.ndarray) -> np.ndarray:
        s = self.fx.s
        out = song + voice * s["monitor_level"]
        test = self.mictest.render(len(out), s["volume"])  # mic test playback
        return out if test is None else out + test

    def _song_taps(self, song: np.ndarray) -> None:
        """The song also goes to Discord and the mix recording when those want it.
        (The singer's visuals come from songviz, analysed ahead of time.)"""
        if self.dc_stream is not None and self.fx.s["discord"]["send_song"]:
            self.dc_song_q.push(song)
        if self.recorder.mix_active:
            self.mixsong_q.push(song)

    def _duplex_cb(self, indata: np.ndarray, outdata: np.ndarray, frames: int, time_info: Any, status: sd.CallbackFlags) -> None:
        """ASIO: mic in and headphones out in one callback, no buffering in between."""
        now = time.perf_counter()
        self._last_in = self._last_out = now
        if status:
            self.xruns += 1
        self._count_late(now, frames)
        voice = self._mic_block(indata, now)
        song = self.player.render(frames, now + self.out_latency)
        outdata[:] = self._mix_out(song, voice)
        self._song_taps(song)

    def _count_late(self, now: float, frames: int) -> None:
        """ASIO asks for the next buffer every frames/sr seconds. A gap of 1.5 buffers means
        this callback (Python, waiting for the GIL or for slow work) missed its turn.
        Gaps over 0.5 s are a stream that was stopped, not a click. (Windows audio hands
        out buffers in bursts, so the WASAPI path is measured by monitor_underruns.)"""
        gap = now - self._last_cb
        self._last_cb = now
        if 1.5 * frames / self.sr < gap < 0.5:
            self.late += 1

    def _in_cb(self, indata: np.ndarray, frames: int, time_info: Any, status: sd.CallbackFlags) -> None:
        now = time.perf_counter()
        self._last_in = now
        if status:
            self.xruns += 1
        self.mon_q.push(self._mic_block(indata, now))

    def _out_cb(self, outdata: np.ndarray, frames: int, time_info: Any, status: sd.CallbackFlags) -> None:
        if status:
            self.xruns += 1
        now = time.perf_counter()
        self._last_out = now
        song = self.player.render(frames, now + self.out_latency)
        outdata[:] = self._mix_out(song, self.mon_q.pull_adaptive(frames))
        self._song_taps(song)

    def _take_batch(self, q: queue.Queue) -> list[Any]:
        """Wait for a queued mic block, then gather what arrives in the next 10 ms. The
        background threads then wake ~100 times a second instead of once per audio buffer
        (345/s at 128 samples): measured on the Scarlett, their many short turns with the
        GIL were what still kept the audio callback waiting now and then (clicks)."""
        try:
            items = [q.get(timeout=0.25)]
        except queue.Empty:
            return []
        time.sleep(0.01)
        while True:
            try:
                items.append(q.get_nowait())
            except queue.Empty:
                return items

    def _fx_loop(self) -> None:
        """Worker: the full chain (with Noise Suppression) for Discord and recordings."""
        while not self._stop.is_set():
            blocks = self._take_batch(self._fxq)
            if not blocks:
                continue
            x = np.concatenate(blocks)
            full = None
            try:
                full = self.fx.process_full(x)
            except Exception as exc:
                print(f"[fx] full chain error: {exc!r}")
                self.fx.kill(f"Effects stopped after an error: {exc}")
            if full is None:
                full = np.repeat(x[:, None], 2, axis=1).astype(np.float32)
            self.mictest.feed(x, full)
            if self.mictest.take_changed():
                if self.mictest.phase != "recording":
                    self._ctl.submit(self._close_cable_rec)
                self.emit_state()
            if self.dc_stream is not None:
                self.dc_q.push(full)
            if self.recorder.active:
                self.recorder.write_fx(full)
                if self.recorder.mix_active:
                    self.recorder.write_mix(full + self.mixsong_q.pull(len(full)))
            if len(full):
                self._meter["out_peak"] = max(self._meter["out_peak"], float(np.abs(full).max()))

    # ------------------------------------------------ mic test
    @_on_ctl
    def start_mictest(self, seconds: float) -> None:
        """Record the test; from the cable's far end too while the Discord send runs."""
        self._close_cable_rec()
        stream = None
        idx = find_cable_return(self.dc_info["device"]) if self.dc_stream is not None else None
        if idx is not None:
            try:
                stream = sd.InputStream(
                    device=idx,
                    samplerate=self.sr,
                    blocksize=512,
                    channels=2,
                    dtype="float32",
                    latency="low",
                    callback=lambda indata, *_: self.mictest.feed_cable(indata),
                    extra_settings=self._wasapi(False),
                )
            except Exception as exc:
                print(f"[mictest] can't listen to the cable: {exc!r}")
        self.mictest.start(self.sr, seconds, self.fx.s["volume"], cable=stream is not None)
        if stream is not None:
            stream.start()
            self.cable_rec = stream

    def _close_cable_rec(self) -> None:
        if self.cable_rec is not None:
            try:
                self.cable_rec.abort()
                self.cable_rec.close()
            except Exception:
                pass
            self.cable_rec = None

    def _dc_cb(self, outdata: np.ndarray, frames: int, time_info: Any, status: sd.CallbackFlags) -> None:
        self._last_dc = time.perf_counter()
        d = self.fx.s["discord"]
        out = self.dc_q.pull_adaptive(frames)
        if d["send_song"]:
            out += self.dc_song_q.pull_adaptive(frames)
        np.clip(out, -1.0, 1.0, out=out)
        outdata[:] = out

    def _monitor_ms(self) -> float | None:
        """Mic -> effects -> headphones delay (what decides if the effects feel attached)."""
        if not self.in_info or not self.out_info:
            return None
        extra = 0.0 if self.duplex else self.mon_q.target / self.sr * 1000.0
        return self.in_info["latency_ms"] + self.out_info["latency_ms"] + extra

    def read_meters(self) -> dict[str, Any]:
        """Levels since the last call (dBFS), for the effects panel meters."""
        m = self._meter
        in_peak, in_sq, in_n, out_peak = m["in_peak"], m["in_sq"], m["in_n"], m["out_peak"]
        m["in_peak"] = m["in_sq"] = m["out_peak"] = 0.0
        m["in_n"] = 0

        def db(v: float) -> float:
            return 20.0 * math.log10(v) if v > 1e-6 else -120.0

        return {
            "type": "meters",
            "in_peak": db(in_peak),
            "in_rms": db(math.sqrt(in_sq / in_n)) if in_n else -120.0,
            "out_peak": db(out_peak),
            "clip": time.perf_counter() < self.clip_until,
        }

    # ------------------------------------------------ analysis thread
    def _dsp_loop(self) -> None:
        """Hand the mic blocks the callback queued to the analysis process, ~10 ms at once."""
        while not self._stop.is_set():
            items = self._take_batch(self.q)
            if items:  # blocks are contiguous: the last one stamps the batch
                _, t_end, song_t = items[-1]
                self.analyzer.push(np.concatenate([x for x, _, _ in items]), t_end, song_t)

    def _on_pitch(self, t: float, hz: float, clarity: float) -> None:
        if self.recorder.active:
            self.recorder.write_pitch(t, hz, clarity)

    # ------------------------------------------------ controls
    def reconfigure_analysis(self) -> None:
        self.analyzer.configure(self.settings)
        self.emit_state()  # the frame rate may have changed

    def unload_song(self) -> None:
        self.player.unload()

    @_on_ctl
    def load_song(self, song_id: str, title: str, stems: dict[str, np.ndarray], song_sr: int) -> None:
        self.player.load(song_id, title, stems, song_sr, self.sr)
        self.open_output()

    @_on_ctl
    def devices(self) -> dict[str, Any]:
        return list_devices()

    def state(self) -> dict[str, Any]:
        ok, err = rnnoise.available()
        a = self.settings.audio
        return {
            "audio": {
                "hostapi": self._hostapi_name,
                "samplerate": self.sr,
                "blocksize": a.blocksize,
                "input": self.in_info or None,
                "output": self.out_info or None,
                "input_error": self.in_error,
                "output_error": self.out_error,
                "xruns": self.xruns,
                "late": self.late,
                "recoveries": self.recoveries,
                "restarts": self.restarts,
                "dropped": self.dropped,
                "exclusive_input": self.exclusive_input,
                "driver": "ASIO" if self.duplex else "WASAPI",
                "asio_error": self.asio_error,
            },
            "fx": {
                **self.fx.state(),
                "discord_stream": self.dc_info or None,
                "discord_error": self.dc_error,
                "monitor_underruns": self.mon_q.underruns,
                "discord_underruns": self.dc_q.underruns,
                "monitor_ms": self._monitor_ms(),
                "fx_dropped": self.fx_dropped,
            },
            "rnnoise": {"available": ok, "error": err or getattr(self.analyzer, "rnn_error", None)},
            "mictest": self.mictest.state(),
            "player": self.player.state(),
            "recording": self.recorder.state(),
            "calibrating": self.analyzer.calibrating,
            # how the live mic frames are spaced (frontend feeds.ts numbers hops with it)
            "analysis": {"hop_rate": self.analyzer.sr / self.analyzer.hop, "hops_per_frame": self.analyzer.emit_every},
            "settings": self.settings.to_dict(),
        }
