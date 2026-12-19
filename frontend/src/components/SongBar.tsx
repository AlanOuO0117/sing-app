import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { singer } from "../lib/feeds";
import { useClickOutside, useHover, useRafCanvas } from "../lib/hooks";
import { fmtTime } from "../lib/music";
import { store } from "../lib/store";
import { drawReadout, previewSong, seekSong, skipSong } from "../lib/timeline";
import type { BackendState, MixMode, PitchMode, SongEntry } from "../lib/types";
import { Tip } from "./fx/Tip";
import { Bolt, Caret, Eject, Folder, PauseBars, Play, Stop, Trash } from "./Icons";

interface Props {
  state: BackendState | null;
  onSubmitFile: (file: File) => void;
  visualize: PitchMode | null;
  onVisualize: (mode: PitchMode) => void;
}

function Segmented<T extends string>({ value, options, onChange, disabled }: { value: T; options: [T, string, string][]; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className={`seg ${disabled ? "disabled" : ""}`}>
      {options.map(([v, label, title]) => (
        <button key={v} className={v === value ? "on" : ""} title={title} disabled={disabled} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function Library({ current }: { current: string | null }) {
  const [open, setOpen] = useState(false);
  const [songs, setSongs] = useState<SongEntry[]>([]);
  const close = useCallback(() => setOpen(false), []);
  const ref = useClickOutside<HTMLDivElement>(open, close);
  const refresh = useCallback(() => api.songs().then(setSongs).catch(() => setSongs([])), []);
  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);
  return (
    <div className="dd" ref={ref}>
      <button className={`btn ghost ${open ? "on" : ""}`} onClick={() => setOpen((o) => !o)} title="Cached songs open instantly">
        <Folder /> Library <Caret />
      </button>
      {open && (
        <div className="dd-menu left library">
          {songs.length === 0 && <div className="dd-empty">No separated songs yet</div>}
          {songs.map((s) => (
            <div key={s.id} className={`lib-row ${s.id === current ? "checked" : ""}`}>
              <button
                className="lib-load"
                onClick={async () => {
                  setOpen(false);
                  try {
                    await api.loadSong(s.id);
                  } catch (e) {
                    store.toast("error", (e as Error).message);
                  }
                }}
              >
                <span className="lib-title">{s.title}</span>
                <span className="dd-hint">{fmtTime(s.duration)}</span>
              </button>
              <button
                className="lib-del"
                title="Delete cached stems"
                onClick={async () => {
                  if (!confirm(`Delete the cached stems for "${s.title}"?`)) return;
                  await api.deleteSong(s.id).catch((e) => store.toast("error", (e as Error).message));
                  refresh();
                }}
              >
                <Trash />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const TL_BG = "#111114"; // --bg-1
const BAR = 3; // px per waveform bar: 2 px bar + 1 px gap
/** The bars span this many dB below full scale. */
const TL_DB = 42;

/** Bar heights (0..1) of the singer's waveform over the whole song, one per BAR px. */
function envelope(n: number, duration: number): Float32Array {
  const out = new Float32Array(n);
  const s = singer.wave;
  if (!singer.ready || !s.width || duration <= 0) return out;
  for (let i = 0; i < n; i++) {
    let peak = 0;
    for (let k = s.index((i / n) * duration); k < s.index(((i + 1) / n) * duration); k++) {
      const o = s.at(k);
      if (o >= 0) peak = Math.max(peak, -s.data[o], s.data[o + 1]);
    }
    out[i] = peak > 0 ? Math.max(0, 1 + (20 * Math.log10(peak)) / TL_DB) : 0;
  }
  return out;
}

/** The song's timeline: the singer's waveform (so verses and choruses are easy to find),
 * played part bright. Click or drag anywhere to move the song; every panel follows live. */
function SongTimeline({ duration, disabled }: { duration: number; disabled: boolean }) {
  const label = useRef<HTMLSpanElement>(null);
  const [hover, hoverProps] = useHover<HTMLCanvasElement>();
  const env = useRef<{ bars: Float32Array; key: string }>({ bars: new Float32Array(0), key: "" });
  const ref = useRafCanvas((ctx, w, h) => {
    const pos = store.songPosition();
    if (label.current) {
      const text = `${fmtTime(pos)} / ${fmtTime(duration)}`;
      if (label.current.textContent !== text) label.current.textContent = text;
    }
    ctx.fillStyle = TL_BG;
    ctx.fillRect(0, 0, w, h);
    const n = Math.max(1, Math.floor(w / BAR));
    const key = `${singer.loadedKey}:${n}:${duration}`;
    if (env.current.key !== key) env.current = { bars: envelope(n, duration), key };
    const bars = env.current.bars;
    const playX = duration ? (pos / duration) * w : 0;
    const mid = h / 2;
    ctx.globalAlpha = disabled ? 0.35 : 1;
    for (let i = 0; i < n; i++) {
      const x = i * BAR;
      const bh = Math.max(2, bars[i] * (h - 4));
      ctx.fillStyle = x + BAR / 2 < playX ? "#E6E6EC" : "#3A3A42";
      ctx.fillRect(x, Math.round(mid - bh / 2), BAR - 1, Math.round(bh));
    }
    if (!disabled) {
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(Math.round(playX) - 1, 0, 2, h);
    }
    ctx.globalAlpha = 1;
    const m = hover.current;
    if (m && !disabled && duration) drawReadout(ctx, m.x, 0, w, h, [fmtTime((m.x / w) * duration)], "x");
  });
  const timeAt = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration;
  };
  return (
    <>
      <canvas
        ref={ref}
        className={`song-timeline ${disabled ? "disabled" : ""}`}
        onPointerLeave={hoverProps.onPointerLeave}
        onPointerDown={(e) => {
          if (disabled) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          previewSong(timeAt(e), true);
        }}
        onPointerMove={(e) => {
          hoverProps.onPointerMove(e);
          if (!disabled && e.currentTarget.hasPointerCapture(e.pointerId)) previewSong(timeAt(e), true);
        }}
        onPointerUp={(e) => {
          if (!disabled && e.currentTarget.hasPointerCapture(e.pointerId)) seekSong(timeAt(e));
        }}
      />
      <span ref={label} className="mono time" />
    </>
  );
}

export function SongBar({ state, onSubmitFile, visualize, onVisualize }: Props) {
  const [url, setUrl] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const player = state?.player;
  const jobs = state?.jobs ?? [];
  const job = jobs.length ? jobs[jobs.length - 1] : null;
  const busy = jobs.some((j) => j.status === "queued" || j.status === "running");
  const showJob = job && (job.status !== "done" || (job.finished && Date.now() / 1000 - job.finished < 8));
  const gpu = state?.gpu;
  const loaded = !!player?.song_id;

  const submit = async () => {
    const u = url.trim();
    if (!u) {
      fileInput.current?.click();
      return;
    }
    try {
      await api.separateUrl(u);
      setUrl("");
    } catch (e) {
      store.toast("error", (e as Error).message);
    }
  };

  const gpuLabel = !gpu?.checked ? "GPU: checking…" : gpu.cuda ? `CUDA · ${gpu.name?.replace("NVIDIA GeForce ", "")}` : "CPU (no CUDA)";

  return (
    <div className="songbar">
      <div className="sb-row">
        {/* first, so its list opens on the left where it stays on screen even full screen */}
        <Library current={player?.song_id ?? null} />
        <div className="url-box">
          <input
            value={url}
            placeholder="Paste a YouTube URL — or drop an MP3 / WAV / FLAC anywhere"
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            spellCheck={false}
          />
          <button className="btn ghost small" title="Choose an audio file" onClick={() => fileInput.current?.click()}>
            <Folder />
          </button>
          <input
            ref={fileInput}
            type="file"
            hidden
            accept=".mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.webm,.mp4,.aiff,.aif,.wma"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onSubmitFile(f);
              e.target.value = "";
            }}
          />
        </div>
        <button className="btn primary" disabled={busy} onClick={submit}>
          <Bolt /> Separate &amp; Load
        </button>
        <span className={`chip ${gpu?.cuda ? "ok" : ""}`} title={gpu?.torch ? `PyTorch ${gpu.torch}, CUDA ${gpu.cuda_version ?? "-"}` : gpu?.error}>
          {gpuLabel}
        </span>
      </div>

      {showJob && job && (
        <div className={`job ${job.status}`}>
          <div className="job-head">
            <span className="job-title">{job.title}</span>
            <span className="job-msg">{job.status === "error" ? job.error : job.message || job.stage}</span>
            {job.precision && <span className="chip ok">{job.precision.toUpperCase()}</span>}
          </div>
          <div className="bar">
            <div className={`fill ${job.stage === "separating" ? "cuda" : ""}`} style={{ width: `${Math.round(job.progress * 100)}%` }} />
          </div>
        </div>
      )}

      <div className="sb-row transport">
        <button
          className="btn round"
          disabled={!loaded}
          title="Play / pause (Space)"
          onClick={() => api.transport("toggle").catch((e) => store.toast("error", e.message))}
        >
          {player?.playing ? <PauseBars /> : <Play />}
        </button>
        <button className="btn round ghost" disabled={!loaded} title="Stop" onClick={() => api.transport("stop").catch(() => {})}>
          <Stop />
        </button>
        <div className="song-title" title={player?.title ?? ""}>
          {player?.title ?? <span className="dim">No song · mic only</span>}
        </div>
        <button
          className="btn round ghost"
          disabled={!loaded}
          title="Eject: unload the song and go back to mic-only practice (E)"
          onClick={() => api.unload().catch((e) => store.toast("error", e.message))}
        >
          <Eject />
        </button>
        <Tip id="songTimeline" className="song-timeline-group">
          <button className="btn ghost small" disabled={!loaded} onClick={() => skipSong(-5)}>
            −5s
          </button>
          <SongTimeline duration={player?.duration ?? 0} disabled={!loaded} />
          <button className="btn ghost small" disabled={!loaded} onClick={() => skipSong(5)}>
            +5s
          </button>
        </Tip>
        <Segmented<MixMode>
          value={player?.mode ?? "full"}
          disabled={!loaded}
          onChange={(mode) => api.mix({ mode })}
          options={[
            ["full", "Full Mix", "Original song (1)"],
            ["karaoke", "Backing", "Karaoke: singer removed (2)"],
            ["study", "Vocals", "Study: isolated original vocals (3)"],
          ]}
        />
        <input
          className="range vol"
          type="range"
          min={0}
          max={1.2}
          step={0.01}
          defaultValue={player?.volume ?? 0.9}
          title="Playback volume"
          onChange={(e) => api.mix({ volume: Number(e.target.value) })}
        />
        <span className="sep" />
        <span className="lbl">Visualize</span>
        <Segmented<PitchMode>
          value={visualize ?? ("" as PitchMode)}
          onChange={onVisualize}
          options={[
            ["mic", "My Mic", "Point every panel at your microphone (M)"],
            ["singer", "Singer", "Point every panel at the original singer's isolated vocals (S)"],
            ["dual", "Dual", "Pitch panels: your line over the singer's notes; spectrum: both (D)"],
          ]}
        />
      </div>
    </div>
  );
}
