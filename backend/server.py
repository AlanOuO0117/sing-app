"""Sing App backend entry point.

    python server.py [--port 8765] [--host 127.0.0.1]

REST for commands, one WebSocket (/ws) for everything live:
  * binary messages  -> analysis frames (see singapp/protocol.py), ~60 fps
  * text JSON        -> {"type": "state"|"transport"|"toast", ...}
"""

from __future__ import annotations

import argparse
import asyncio
import collections
import contextlib
import gc
import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI, File, Header, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel

from singapp import __version__, library, songviz
from singapp.audio_engine import MIX_MODES, AudioEngine
from singapp.config import UPLOADS_DIR, load_settings, save_settings
from singapp.separation import REF_VERSION, Job, SeparationManager

TOKEN = os.environ.get("SINGAPP_TOKEN", "")
AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".webm", ".mp4", ".wma", ".aiff", ".aif"}


def _raise_timer_resolution() -> None:
    """1 ms Windows timer so the event loop wakes promptly for 60+ fps streaming.
    (Python's thread switch interval stays at its 5 ms default: a 0.5 ms one was tried
    and made the audio and the visuals stutter, because every thread then keeps being
    interrupted mid-work.)"""
    if sys.platform == "win32":
        import ctypes

        with contextlib.suppress(Exception):
            ctypes.WinDLL("winmm").timeBeginPeriod(1)


# ---------------------------------------------------------------- websocket fan-out
class Client:
    def __init__(self, ws: WebSocket) -> None:
        self.ws = ws
        # Frames carry *new* pitch / waveform / spectrogram columns, so a dropped frame
        # is a gap in the picture. Keep ~2 s at 60 fps; only a stuck client loses data.
        self.frames: collections.deque[bytes] = collections.deque(maxlen=120)
        self.events: collections.deque[str] = collections.deque()
        self.wake = asyncio.Event()

    def push_frame(self, b: bytes) -> None:
        self.frames.append(b)
        self.wake.set()

    def push_event(self, s: str) -> None:
        self.events.append(s)
        self.wake.set()

    async def run(self) -> None:
        while True:
            await self.wake.wait()
            self.wake.clear()
            while self.events:
                await self.ws.send_text(self.events.popleft())
            while self.frames:
                await self.ws.send_bytes(self.frames.popleft())


class Hub:
    def __init__(self) -> None:
        self.clients: set[Client] = set()
        self.loop: asyncio.AbstractEventLoop | None = None
        self._state_pending = False

    def _fan_frame(self, b: bytes) -> None:
        for c in self.clients:
            c.push_frame(b)

    def _fan_event(self, s: str) -> None:
        for c in self.clients:
            c.push_event(s)

    # thread-safe entry points
    def frame(self, b: bytes) -> None:
        if self.loop and self.clients:
            self.loop.call_soon_threadsafe(self._fan_frame, b)

    def event(self, payload: dict[str, Any]) -> None:
        if self.loop:
            self.loop.call_soon_threadsafe(self._fan_event, json.dumps(payload))

    def state_changed(self) -> None:
        """Coalesce bursts of changes into one state message."""
        if not self.loop or self._state_pending:
            return
        self._state_pending = True

        def send() -> None:
            self._state_pending = False
            self._fan_event(json.dumps({"type": "state", "state": full_state()}))

        self.loop.call_soon_threadsafe(lambda: self.loop.call_later(0.03, send))  # type: ignore[union-attr]


hub = Hub()
settings = load_settings()
engine = AudioEngine(settings, emit_frame=hub.frame, emit_state=hub.state_changed)
with contextlib.suppress(ValueError):
    engine.restarts = int(os.environ.get("SINGAPP_RESTARTS", "0"))  # crash restarts by the Electron shell


def _on_job_done(job: Job) -> None:
    if job.autoload and job.song_id:
        try:
            _load_song(job.song_id)
        except Exception as exc:
            hub.event({"type": "toast", "level": "error", "message": f"Could not load song: {exc}"})
    hub.state_changed()


separations = SeparationManager(on_change=hub.state_changed, on_done=_on_job_done)
viz = songviz.VizBuilder(on_change=hub.state_changed)


def full_state() -> dict[str, Any]:
    s = engine.state()
    s["version"] = __version__
    s["jobs"] = separations.jobs_state()
    s["gpu"] = separations.gpu_info()
    s["viz"] = viz.state()
    return s


def _load_song(song_id: str) -> None:
    meta = library.read_meta(song_id) or {}
    stems, sr = library.load_stems(song_id)
    engine.load_song(song_id, meta.get("title", song_id), stems, sr)
    viz.request(song_id, settings)
    hub.state_changed()
    if int(meta.get("ref_version", 1)) < REF_VERSION:
        separations.pool.submit(_refresh_reference, song_id)


def _refresh_reference(song_id: str) -> None:
    """Songs cached before a detector upgrade get their singer notes re-analysed."""
    hub.event({"type": "toast", "level": "info", "message": "Re-analysing the singer's notes with the new pitch detector…"})
    try:
        separations.rebuild_reference(song_id)  # in a child process
    except Exception as exc:
        hub.event({"type": "toast", "level": "error", "message": f"Re-analysis failed: {exc}"})
        return
    if engine.player.song_id == song_id:
        engine.player.ref_rev += 1
    hub.state_changed()
    hub.event({"type": "toast", "level": "info", "message": "Singer notes updated"})


# ---------------------------------------------------------------- app
@contextlib.asynccontextmanager
async def lifespan(_: FastAPI):  # type: ignore[no-untyped-def]
    _raise_timer_resolution()
    hub.loop = asyncio.get_running_loop()
    engine.start()
    separations.probe()
    # A full garbage collection walks every object while holding the GIL: ~50 ms for this
    # heap, long enough to stop the audio callback (a click). What exists after startup
    # lives as long as the app, so leave it out of collections.
    gc.freeze()
    ticker = asyncio.create_task(_transport_ticker())
    meters = asyncio.create_task(_meter_ticker())
    try:
        yield
    finally:
        ticker.cancel()
        meters.cancel()
        engine.shutdown()
        separations.pool.shutdown(wait=False, cancel_futures=True)
        viz.forget()  # stops a running build at its next check
        viz.pool.shutdown(wait=False, cancel_futures=True)


async def _transport_ticker() -> None:
    last: tuple | None = None
    while True:
        await asyncio.sleep(0.1)
        p = engine.player
        cur = (p.song_id, round(p.position, 1), p.playing)
        if cur != last:
            if last is not None and (cur[0] != last[0] or cur[2] != last[2]):
                hub.state_changed()
            last = cur
            hub._fan_event(json.dumps({"type": "transport", "position": p.position,
                                       "duration": p.duration, "playing": p.playing}))


async def _meter_ticker() -> None:
    """Input / output levels for the effects panel, 20 times a second while a window listens."""
    while True:
        await asyncio.sleep(0.05)
        m = engine.read_meters()
        if hub.clients and engine.visuals_active:
            hub._fan_event(json.dumps(m))


app = FastAPI(title="Sing App backend", version=__version__, lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^(null|file://.*|https?://(localhost|127\.0\.0\.1)(:\d+)?)$",
    allow_methods=["*"],
    allow_headers=["*"],
)


def auth(x_singapp_token: str | None = Header(default=None)) -> None:
    if TOKEN and x_singapp_token != TOKEN:
        raise HTTPException(status_code=401, detail="bad token")


def _ok() -> dict[str, Any]:
    hub.state_changed()
    return {"ok": True}


class AudioConfigBody(BaseModel):
    input_device: str | None = None
    output_device: str | None = None
    samplerate: int | None = None
    blocksize: int | None = None
    exclusive_input: bool | None = None
    exclusive_output: bool | None = None
    driver: str | None = None
    input_channel: int | None = None


class SectionBody(BaseModel):
    model_config = {"extra": "allow"}


class MixBody(BaseModel):
    mode: str | None = None
    volume: float | None = None


class TransportBody(BaseModel):
    action: str  # play | pause | toggle | seek | stop
    position: float | None = None


class SeparateBody(BaseModel):
    url: str | None = None
    path: str | None = None


class RecordBody(BaseModel):
    action: str  # start | stop | toggle


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"ok": True, "version": __version__}


@app.get("/api/state", dependencies=[Depends(auth)])
def get_state() -> dict[str, Any]:
    return full_state()


@app.get("/api/devices", dependencies=[Depends(auth)])
def get_devices() -> dict[str, Any]:
    return engine.devices()


@app.post("/api/devices/rescan", dependencies=[Depends(auth)])
def rescan_devices() -> dict[str, Any]:
    """Re-read the device list (e.g. after plugging in or waking the Scarlett)."""
    return engine.rescan()


@app.post("/api/audio/config", dependencies=[Depends(auth)])
def audio_config(body: AudioConfigBody) -> dict[str, Any]:
    data = body.model_dump(exclude_unset=True)
    settings.update("audio", data)
    save_settings(settings)
    engine.restart()
    return _ok()


@app.post("/api/audio/restart", dependencies=[Depends(auth)])
def audio_restart() -> dict[str, Any]:
    engine.restart()
    return _ok()


def _section(name: str, body: dict[str, Any]) -> dict[str, Any]:
    settings.update(name, body)
    save_settings(settings)
    engine.reconfigure_analysis()
    if engine.player.song_id:  # the singer's picture follows the same settings
        viz.request(engine.player.song_id, settings)
    return _ok()


@app.post("/api/noise", dependencies=[Depends(auth)])
def set_noise(body: SectionBody) -> dict[str, Any]:
    return _section("noise", body.model_dump())


@app.post("/api/noise/calibrate", dependencies=[Depends(auth)])
def calibrate() -> dict[str, Any]:
    engine.analyzer.request_calibration(1.5)
    return _ok()


@app.post("/api/pitch", dependencies=[Depends(auth)])
def set_pitch(body: SectionBody) -> dict[str, Any]:
    return _section("pitch", body.model_dump())


@app.post("/api/view", dependencies=[Depends(auth)])
def set_view(body: SectionBody) -> dict[str, Any]:
    return _section("view", body.model_dump())


@app.post("/api/mix", dependencies=[Depends(auth)])
def set_mix(body: MixBody) -> dict[str, Any]:
    p = engine.player
    if body.mode is not None:
        if body.mode not in MIX_MODES:
            raise HTTPException(400, "mode must be full, karaoke or study")
        p.mode = body.mode
    if body.volume is not None:
        p.volume = float(min(1.5, max(0.0, body.volume)))
    return _ok()


@app.post("/api/transport", dependencies=[Depends(auth)])
def transport(body: TransportBody) -> dict[str, Any]:
    p = engine.player
    if p.tracks is None:
        raise HTTPException(409, "no song loaded")
    if body.action == "play":
        engine.open_output()
        p.set_playing(True)
    elif body.action == "pause":
        p.set_playing(False)
    elif body.action == "toggle":
        engine.open_output()
        p.set_playing(not p.playing)
    elif body.action == "stop":
        p.set_playing(False)
        p.seek(0.0)
    elif body.action == "seek":
        p.seek(body.position or 0.0)
    else:
        raise HTTPException(400, "unknown action")
    return _ok()


@app.post("/api/player/unload", dependencies=[Depends(auth)])
def unload_song() -> dict[str, Any]:
    """Eject the song: stop playback and go back to mic-only practice."""
    engine.unload_song()
    viz.forget()
    return _ok()


@app.get("/api/songs", dependencies=[Depends(auth)])
def songs() -> list[dict[str, Any]]:
    return library.list_songs()


@app.post("/api/songs/{song_id}/load", dependencies=[Depends(auth)])
def load_song(song_id: str) -> dict[str, Any]:
    try:
        if not library.is_complete(song_id):
            raise HTTPException(404, "song not found")
        _load_song(song_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return _ok()


@app.get("/api/songs/{song_id}/reference", dependencies=[Depends(auth)])
def song_reference(song_id: str) -> dict[str, Any]:
    try:
        if not library.is_complete(song_id):
            raise HTTPException(404, "song not found")
        return library.load_reference(song_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@app.get("/api/songs/{song_id}/viz", dependencies=[Depends(auth)])
def song_viz(song_id: str) -> FileResponse:
    """The singer's whole-song visuals (format: singapp/songviz.py), once state.viz is ready."""
    try:
        path = songviz.viz_path(song_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    if not path.exists():
        raise HTTPException(404, "the singer's visuals are not ready yet")
    return FileResponse(path, media_type="application/octet-stream")


@app.delete("/api/songs/{song_id}", dependencies=[Depends(auth)])
def delete_song(song_id: str) -> dict[str, Any]:
    if engine.player.song_id == song_id:
        engine.unload_song()
        viz.forget()
    try:
        library.delete_song(song_id)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return _ok()


@app.post("/api/separate", dependencies=[Depends(auth)])
def separate(body: SeparateBody) -> dict[str, Any]:
    if body.url:
        url = body.url.strip()
        if not url.lower().startswith(("http://", "https://")):
            raise HTTPException(400, "URL must start with http:// or https://")
        job = separations.submit_url(url)
    elif body.path:
        path = Path(body.path)
        if not path.is_file():
            raise HTTPException(404, "file not found")
        if path.suffix.lower() not in AUDIO_EXTS:
            raise HTTPException(400, f"unsupported file type {path.suffix}")
        job = separations.submit_file(path)
    else:
        raise HTTPException(400, "give a url or a path")
    hub.state_changed()
    return {"ok": True, "job": job.id}


@app.post("/api/separate/upload", dependencies=[Depends(auth)])
async def separate_upload(file: UploadFile = File(...)) -> dict[str, Any]:
    name = Path(file.filename or "upload.wav").name
    if Path(name).suffix.lower() not in AUDIO_EXTS:
        raise HTTPException(400, f"unsupported file type {Path(name).suffix}")
    dest = UPLOADS_DIR / f"{int(time.time())}_{name}"
    with open(dest, "wb") as f:
        shutil.copyfileobj(file.file, f)
    job = separations.submit_file(dest, title=Path(name).stem)
    hub.state_changed()
    return {"ok": True, "job": job.id}


@app.post("/api/record", dependencies=[Depends(auth)])
def record(body: RecordBody) -> dict[str, Any]:
    r = engine.recorder
    action = body.action
    if action == "toggle":
        action = "stop" if r.active else "start"
    if action == "start":
        fx = engine.fx.s
        path = r.start(engine.sr, fx=fx["record_fx"], mix=fx["record_mix"])
        hub.state_changed()
        return {"ok": True, "path": str(path)}
    path = r.stop()
    hub.state_changed()
    if path:
        names = " + ".join(p.name for p in r.files) or path.name
        hub.event({"type": "toast", "level": "info", "message": f"Saved {names}"})
    return {"ok": True, "path": str(path) if path else None}


# ---------------------------------------------------------------- vocal effects
@app.post("/api/fx", dependencies=[Depends(auth)])
def fx_update(body: SectionBody) -> dict[str, Any]:
    """Partial update: params, macros, bypass / toggle_bypass, monitor_mode,
    monitor_level, volume, discord {send, toggle_send, device, send_song},
    record_fx, record_mix."""
    data = body.model_dump()
    s = engine.fx.s
    before = (s["monitor_mode"], s["discord"]["send"], s["discord"]["device"])
    engine.fx.update(data)
    after = (s["monitor_mode"], s["discord"]["send"], s["discord"]["device"])
    if after[2] != before[2]:
        engine.set_discord_device()
    if after[:2] != before[:2]:
        engine.apply_fx_routing(mode_changed=after[0] != before[0])
    return _ok()


class PresetBody(BaseModel):
    action: str  # load | save | rename | delete
    name: str = ""
    new_name: str = ""


@app.post("/api/fx/preset", dependencies=[Depends(auth)])
def fx_preset(body: PresetBody) -> dict[str, Any]:
    try:
        engine.fx.preset(body.action, body.name, body.new_name)
    except (KeyError, ValueError) as exc:
        raise HTTPException(400, str(exc.args[0] if exc.args else exc)) from exc
    return _ok()


class AbBody(BaseModel):
    action: str  # switch | copy


@app.post("/api/fx/ab", dependencies=[Depends(auth)])
def fx_ab(body: AbBody) -> dict[str, Any]:
    try:
        engine.fx.ab(body.action)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    return _ok()


@app.get("/api/fx/summary", dependencies=[Depends(auth)])
def fx_summary() -> dict[str, Any]:
    """Small status for the tray icon."""
    fx = engine.fx
    s = fx.s
    problems = []
    if engine.in_stream is None:
        problems.append(engine.in_error or "Microphone not connected, waiting…")
    if engine.out_stream is None:
        problems.append(engine.out_error or "Headphone output not open")
    if fx.error:
        problems.append(fx.error)
    if s["discord"]["send"] and engine.dc_stream is None:
        problems.append(engine.dc_error or "Discord send not running")
    return {
        "bypass": s["bypass"],
        "discord_send": s["discord"]["send"],
        "preset": s["preset"],
        "modified": s["modified"],
        "presets": [p["name"] for p in fx.preset_names()],
        "problem": "; ".join(problems) or None,
        "input": engine.in_info.get("device"),
    }


class MicTestBody(BaseModel):
    action: str  # start | play | stop
    which: str = "fx"  # play: "fx" (as Discord hears it) or "raw" (the plain mic)
    seconds: float = 5.0


@app.post("/api/mictest", dependencies=[Depends(auth)])
def mic_test(body: MicTestBody) -> dict[str, Any]:
    """Record a few seconds, then suggest a volume (state.mictest) and play it back."""
    t = engine.mictest
    if body.action == "start":
        if engine.in_stream is None:
            raise HTTPException(409, engine.in_error or "The microphone isn't connected")
        engine.start_mictest(min(10.0, max(2.0, body.seconds)))
    elif body.action == "play":
        try:
            t.play(body.which, engine.sr)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
    elif body.action == "stop":
        t.stop()
    else:
        raise HTTPException(400, "action must be start, play or stop")
    return _ok()


class VisualsBody(BaseModel):
    active: bool


@app.post("/api/visuals", dependencies=[Depends(auth)])
def set_visuals(body: VisualsBody) -> dict[str, Any]:
    """The window is hidden in the tray: stop pitch / spectrum analysis to save CPU.
    The effects keep running. (Recording keeps analysis on for the pitch CSV.)"""
    engine.visuals_active = bool(body.active)
    return {"ok": True}


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    if TOKEN and ws.query_params.get("token") != TOKEN:
        await ws.close(code=4401)
        return
    await ws.accept()
    client = Client(ws)
    hub.clients.add(client)
    client.push_event(json.dumps({"type": "state", "state": full_state()}))
    sender = asyncio.create_task(client.run())
    try:
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                client.push_event(json.dumps({"type": "pong", "t": time.perf_counter()}))
    except WebSocketDisconnect:
        pass
    finally:
        hub.clients.discard(client)
        sender.cancel()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=int(os.environ.get("SINGAPP_PORT", "8765")))
    args = ap.parse_args()
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning", ws_ping_interval=20)


if __name__ == "__main__":
    main()
