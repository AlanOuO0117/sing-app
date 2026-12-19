"""1-click vocal separation: yt-dlp download -> ffmpeg decode -> Demucs htdemucs on
CUDA (FP16 autocast) -> 48 kHz stems + offline reference pitch track, cached per song."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import time
import traceback
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from . import child, library
from .config import DOWNLOADS_DIR
from .pitch import HarmonicSalience, PitchDetector, hz_to_midi, median_filter_midi, segment_notes

MODEL_NAME = "htdemucs"
OUT_SR = 48000
REF_HOP_S = 0.01
# Bump when the reference pitch analysis changes: cached songs built with an
# older version are re-analysed automatically the next time they are loaded.
REF_VERSION = 3


def find_ffmpeg() -> str:
    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as exc:  # pragma: no cover - depends on the machine
        raise RuntimeError("ffmpeg not found: install it or `pip install imageio-ffmpeg`") from exc


def decode_audio(path: Path, sr: int, channels: int = 2) -> np.ndarray:
    """Decode any format ffmpeg understands to float32 (n, channels)."""
    cmd = [find_ffmpeg(), "-nostdin", "-v", "error", "-i", str(path), "-vn", "-f", "f32le",
           "-acodec", "pcm_f32le", "-ac", str(channels), "-ar", str(sr), "-"]
    proc = subprocess.run(cmd, capture_output=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {proc.stderr.decode(errors='replace')[-400:]}")
    data = np.frombuffer(proc.stdout, dtype=np.float32)
    if data.size < channels * sr // 2:
        raise RuntimeError("decoded audio is empty or shorter than 0.5 s")
    return data[: data.size // channels * channels].reshape(-1, channels).copy()


def file_digest(path: Path) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def build_reference(vocals_mono: np.ndarray, sr: int) -> dict[str, np.ndarray]:
    """Offline pitch track of the isolated singer, same detector as the live path."""
    det = PitchDetector(sr, 75.0, 1200.0, "mpm", 0.80)
    hop = int(round(REF_HOP_S * sr))
    # fused with harmonic salience so backing harmonies in the stem don't pull
    # the lead line an octave down
    times, hz, clar, rms = det.detect_track(vocals_mono, hop, salience=HarmonicSalience(sr, det.nfft))
    voiced_rms = rms[hz > 0]
    floor = max(-55.0, (np.percentile(voiced_rms, 95) - 35.0) if voiced_rms.size else -55.0)
    midi = np.full(len(hz), np.nan)
    ok = (hz > 0) & (rms > floor)
    midi[ok] = [hz_to_midi(h) for h in hz[ok]]
    midi = median_filter_midi(midi, 5)
    notes = segment_notes(times, midi, min_dur=0.08)
    return {
        "hop": np.float64(hop / sr),
        "t0": np.float64(times[0] if len(times) else 0.0),
        "midi": midi.astype(np.float32),
        "notes": np.array(notes, dtype=np.float64).reshape(-1, 3),
    }


@dataclass
class Job:
    id: str
    kind: str  # "url" | "file"
    source: str
    title: str = ""
    song_id: str | None = None
    status: str = "queued"  # queued | running | done | error
    stage: str = "queued"
    progress: float = 0.0
    message: str = ""
    error: str | None = None
    cached: bool = False
    device: str | None = None
    precision: str | None = None
    started: float = field(default_factory=time.time)
    finished: float | None = None
    autoload: bool = True


class _TqdmShim:
    """Stands in for the `tqdm` module inside demucs.apply to report chunk progress."""

    def __init__(self, cb: Callable[[float], None]) -> None:
        self.cb = cb

    def tqdm(self, iterable: Any, **_: Any) -> Any:
        items = list(iterable)
        total = max(1, len(items))
        for i, item in enumerate(items):
            yield item
            self.cb((i + 1) / total)


def probe_gpu() -> dict[str, Any]:
    """What the song bar shows: PyTorch and the GPU it will separate on."""
    try:
        import torch

        cuda = torch.cuda.is_available()
        return {"checked": True, "cuda": cuda, "torch": torch.__version__,
                "name": torch.cuda.get_device_name(0) if cuda else "CPU", "cuda_version": torch.version.cuda}
    except Exception as exc:
        return {"checked": True, "cuda": False, "name": None, "error": f"PyTorch unavailable: {exc}"}


class Separator:
    """The Demucs model on the GPU (in the separation child process)."""

    def __init__(self) -> None:
        self.model = None
        self.device = None

    def load(self) -> None:
        if self.model is not None:
            return
        import torch
        from demucs.pretrained import get_model

        # Demucs checkpoints pickle their model class. torch >= 2.6 defaults to
        # weights_only=True, which refuses them; the official htdemucs weights
        # are hash-checked by demucs, so allow full unpickling for this load only.
        orig_load = torch.load

        def _load(*args: Any, **kwargs: Any) -> Any:
            kwargs.setdefault("weights_only", False)
            return orig_load(*args, **kwargs)

        torch.load = _load
        try:
            model = get_model(MODEL_NAME)
        finally:
            torch.load = orig_load
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        if self.device.type == "cuda":
            torch.backends.cudnn.benchmark = True
            torch.backends.cuda.matmul.allow_tf32 = True
        model.to(self.device).eval()
        self.model = model

    def separate(self, mix: np.ndarray, sr_in: int, progress: Callable[[float], None]) -> tuple[dict[str, np.ndarray], str]:
        """mix: (n, 2) float32 at the model rate. Returns 48 kHz stems and the precision used."""
        import torch
        import demucs.apply as dapply
        from julius import resample_frac

        self.load()
        model = self.model
        assert model is not None
        wav = torch.from_numpy(mix.T.copy())  # (2, n)
        ref = wav.mean(0)
        mean, std = ref.mean(), ref.std() + 1e-8
        x = ((wav - mean) / std)[None].to(self.device)

        orig_tqdm = dapply.tqdm
        dapply.tqdm = _TqdmShim(progress)
        precision = "fp32"
        try:
            with torch.inference_mode():
                out = None
                if self.device.type == "cuda":
                    try:
                        # FP16 autocast: convolutions / attention run in half precision on the
                        # tensor cores, STFT stays FP32 for numerical safety.
                        with torch.autocast("cuda", dtype=torch.float16):
                            out = dapply.apply_model(model, x, shifts=1, split=True, overlap=0.25,
                                                     progress=True, device=self.device)
                        out = out.float()
                        if not torch.isfinite(out).all():
                            out = None
                        else:
                            precision = "fp16"
                    except RuntimeError:
                        out = None
                        torch.cuda.empty_cache()
                if out is None:
                    out = dapply.apply_model(model, x, shifts=1, split=True, overlap=0.25,
                                             progress=True, device=self.device)
                out = out[0] * std + mean  # (sources, 2, n)
                names = list(model.sources)
                vi = names.index("vocals")
                vocals = out[vi]
                inst = out.sum(0) - vocals
                mix_t = wav.to(out.device)
                stacked = torch.stack([mix_t, vocals, inst])
                if sr_in != OUT_SR:
                    stacked = resample_frac(stacked, sr_in, OUT_SR)
                arr = stacked.float().cpu().numpy()
        finally:
            dapply.tqdm = orig_tqdm
            if self.device is not None and self.device.type == "cuda":
                torch.cuda.empty_cache()
        stems = {"original": arr[0].T, "vocals": arr[1].T, "no_vocals": arr[2].T}
        return stems, precision


def rebuild_reference(song_id: str) -> None:
    """Re-run the singer pitch analysis for a cached song (no re-separation)."""
    d = library.song_dir(song_id)
    vocals, sr = sf.read(d / "vocals.wav", dtype="float32", always_2d=True)
    ref = build_reference(vocals.mean(axis=1), sr)
    tmp = d / "ref_pitch.tmp.npz"
    np.savez(tmp, **ref)
    tmp.replace(d / "ref_pitch.npz")
    meta = library.read_meta(song_id) or {}
    meta["ref_version"] = REF_VERSION
    library.write_meta(song_id, meta)


class SeparationManager:
    """Backend side: one job at a time, each in its own child process (singapp/child.py
    says why). The child reports the job as JSON lines; this mirrors them into `jobs`."""

    def __init__(self, on_change: Callable[[], None], on_done: Callable[[Job], None]) -> None:
        self.on_change = on_change
        self.on_done = on_done
        self.jobs: dict[str, Job] = {}
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="separate")
        self.gpu: dict[str, Any] = {"checked": False, "cuda": None, "name": None, "torch": None}

    def gpu_info(self) -> dict[str, Any]:
        return self.gpu

    def probe(self) -> None:
        """Ask a child which GPU PyTorch sees (the song bar shows it)."""

        def run() -> None:
            try:
                lines = self._child(["probe"])
                self.gpu = json.loads(next(x for x in reversed(lines) if x.startswith("{")))
            except Exception as exc:
                self.gpu = {"checked": True, "cuda": False, "name": None, "error": f"PyTorch unavailable: {exc}"}
            self.on_change()

        self.pool.submit(run)

    def rebuild_reference(self, song_id: str) -> None:
        """Re-run the singer's note analysis of a cached song (blocks; raises on failure)."""
        self._child(["reference", song_id])

    def jobs_state(self) -> list[dict[str, Any]]:
        return [asdict(j) for j in sorted(self.jobs.values(), key=lambda j: j.started)[-8:]]

    def submit_url(self, url: str) -> Job:
        return self._submit(Job(id=uuid.uuid4().hex[:10], kind="url", source=url, title=url))

    def submit_file(self, path: Path, title: str | None = None) -> Job:
        return self._submit(Job(id=uuid.uuid4().hex[:10], kind="file", source=str(path), title=title or path.stem))

    def _submit(self, job: Job) -> Job:
        self.jobs[job.id] = job
        self.pool.submit(self._run, job)
        self.on_change()
        return job

    def _run(self, job: Job) -> None:
        def report(fields: dict[str, Any]) -> None:
            job.__dict__.update(fields)
            self.on_change()

        try:
            self._child(["job"], json.dumps(asdict(job)), on_line=report)
        except Exception as exc:
            job.__dict__.update(status="error", stage="error", error=str(exc), message=str(exc), finished=time.time())
        if job.status not in ("done", "error"):  # the child ended without saying how
            job.__dict__.update(status="error", stage="error", error="separation stopped unexpectedly", finished=time.time())
        self.on_change()
        if job.status == "done":
            self.on_done(job)

    @staticmethod
    def _child(args: list[str], stdin_text: str = "", on_line: Callable[[dict[str, Any]], None] | None = None) -> list[str]:
        """Run `python -m singapp.separation <args>`; JSON object lines go to on_line.
        Returns the output lines; raises with the last one if the child failed."""
        proc = child.start(["singapp.separation", *args], stdin_text)
        assert proc.stdout is not None
        lines = []
        for line in proc.stdout:
            line = line.rstrip()
            if not line:
                continue
            lines.append(line)
            if on_line is not None and line.startswith("{"):
                try:
                    on_line(json.loads(line))
                except ValueError:
                    pass
        if proc.wait() != 0:
            raise RuntimeError(next((x for x in reversed(lines) if not x.startswith("{")), f"exit code {proc.returncode}"))
        return lines


class _JobRunner:
    """Child side: downloads, separates and analyses one song, printing the job as it goes."""

    def __init__(self) -> None:
        self.sep = Separator()
        self._last_emit = 0.0

    def _update(self, job: Job, stage: str | None = None, progress: float | None = None,
                message: str | None = None, force: bool = False) -> None:
        if stage is not None:
            job.stage = stage
        if progress is not None:
            job.progress = float(min(1.0, max(0.0, progress)))
        if message is not None:
            job.message = message
        now = time.time()
        if force or now - self._last_emit > 0.1:
            self._last_emit = now
            print(json.dumps(asdict(job)), flush=True)  # the backend's SeparationManager reads it

    def run(self, job: Job) -> None:
        job.status = "running"
        try:
            if job.kind == "url":
                src_path = self._download(job)
            else:
                src_path = Path(job.source)
                if not src_path.is_file():
                    raise FileNotFoundError(f"file not found: {src_path}")
                self._update(job, "hashing", 0.02, "Checking cache…", force=True)
                job.song_id = "file_" + file_digest(src_path)
            assert job.song_id is not None
            if library.is_complete(job.song_id):
                meta = library.read_meta(job.song_id) or {}
                job.title = meta.get("title", job.title)
                job.cached = True
                self._finish(job, "Loaded from cache")
                return
            self._process(job, src_path)
            self._finish(job, "Ready")
        except Exception as exc:
            traceback.print_exc()
            job.status = "error"
            job.error = str(exc) or exc.__class__.__name__
            job.finished = time.time()
            self._update(job, "error", message=job.error, force=True)

    def _finish(self, job: Job, msg: str) -> None:
        job.status = "done"
        job.finished = time.time()
        self._update(job, "done", 1.0, msg, force=True)

    def _download(self, job: Job) -> Path:
        import yt_dlp

        self._update(job, "resolving", 0.01, "Resolving link…", force=True)
        opts: dict[str, Any] = {
            "format": "bestaudio/best",
            "noplaylist": True,
            "quiet": True,
            "no_warnings": True,
            "outtmpl": str(DOWNLOADS_DIR / "%(id)s.%(ext)s"),
            "ffmpeg_location": find_ffmpeg(),
            # YouTube needs a JavaScript runtime for signature solving; Deno is yt-dlp's
            # default, Node.js (shipped with this app's toolchain) is accepted as well.
            "js_runtimes": {"deno": {}, "node": {}},
        }

        def hook(d: dict[str, Any]) -> None:
            if d.get("status") == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                done = d.get("downloaded_bytes") or 0
                frac = done / total if total else 0.0
                speed = d.get("speed") or 0
                self._update(job, "downloading", 0.02 + 0.18 * frac,
                             f"Downloading audio… {done / 1e6:.1f} MB" + (f" @ {speed / 1e6:.1f} MB/s" if speed else ""))

        opts["progress_hooks"] = [hook]
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(job.source, download=False)
            if info is None:
                raise RuntimeError("yt-dlp returned no information for this URL")
            if info.get("_type") == "playlist":
                entries = [e for e in info.get("entries") or [] if e]
                if not entries:
                    raise RuntimeError("playlist is empty")
                info = entries[0]
            job.title = info.get("title") or job.title
            job.song_id = "yt_" + "".join(c if c.isalnum() or c in "-_" else "_" for c in str(info.get("id")))[:60]
            if library.is_complete(job.song_id):
                return Path()
            self._update(job, "downloading", 0.02, "Downloading audio…", force=True)
            result = ydl.process_ie_result(info, download=True)
        downloads = (result or {}).get("requested_downloads") or []
        path = Path(downloads[0]["filepath"]) if downloads else None
        if path is None or not path.exists():
            candidates = sorted(DOWNLOADS_DIR.glob(f"{info.get('id')}.*"))
            if not candidates:
                raise RuntimeError("download finished but the audio file was not found")
            path = candidates[0]
        return path

    def _process(self, job: Job, src_path: Path) -> None:
        import torch

        self._update(job, "loading model", 0.21, "Loading htdemucs on GPU…", force=True)
        self.sep.load()
        job.device = torch.cuda.get_device_name(0) if self.sep.device.type == "cuda" else "CPU"  # type: ignore[union-attr]
        model_sr = int(self.sep.model.samplerate)  # type: ignore[union-attr]

        self._update(job, "decoding", 0.24, "Decoding audio…", force=True)
        mix = decode_audio(src_path, model_sr, 2)
        duration = len(mix) / model_sr

        t0 = time.time()
        label = "CUDA" if self.sep.device is not None and self.sep.device.type == "cuda" else "CPU"
        self._update(job, "separating", 0.26, f"Separating vocals on {label}…", force=True)

        def prog(frac: float) -> None:
            el = time.time() - t0
            eta = el / frac * (1 - frac) if frac > 0.02 else None
            self._update(job, "separating", 0.26 + 0.6 * frac,
                         f"Separating on {label} {frac * 100:.0f}%" + (f" · ~{eta:.0f}s left" if eta else ""))

        stems, precision = self.sep.separate(mix, model_sr, prog)
        job.precision = precision
        sep_time = time.time() - t0

        self._update(job, "writing", 0.88, "Writing stems…", force=True)
        song_id = job.song_id
        assert song_id is not None
        d = library.song_dir(song_id)
        tmp = d.with_name(d.name + ".partial")
        if tmp.exists():
            shutil.rmtree(tmp)
        tmp.mkdir(parents=True)
        peak = max(float(np.abs(s).max()) for s in stems.values())
        scale = 0.999 / peak if peak > 0.999 else 1.0
        for name, data in stems.items():
            sf.write(tmp / f"{name}.wav", (data * scale).astype(np.float32), OUT_SR, subtype="PCM_16")

        self._update(job, "analyzing", 0.93, "Analyzing singer pitch…", force=True)
        ref = build_reference(stems["vocals"].mean(axis=1) * scale, OUT_SR)
        np.savez(tmp / "ref_pitch.npz", **ref)
        meta = {
            "id": song_id,
            "title": job.title,
            "source": job.source,
            "duration": duration,
            "created": time.time(),
            "model": MODEL_NAME,
            "device": job.device,
            "precision": precision,
            "separation_seconds": round(sep_time, 2),
            "samplerate": OUT_SR,
            "ref_version": REF_VERSION,
        }
        (tmp / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
        if d.exists():
            shutil.rmtree(d)
        tmp.rename(d)
        job.message = f"Separated in {sep_time:.1f}s ({precision.upper()})"


def main() -> None:
    """python -m singapp.separation probe | reference SONG_ID | job  (job: Job JSON on stdin)."""
    import sys

    cmd = sys.argv[1]
    if cmd == "probe":
        print(json.dumps(probe_gpu()), flush=True)
    elif cmd == "reference":
        rebuild_reference(sys.argv[2])
    elif cmd == "job":
        _JobRunner().run(Job(**json.load(sys.stdin)))
    else:
        raise SystemExit(f"unknown command {cmd!r}")


if __name__ == "__main__":
    main()
