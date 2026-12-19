/* ------------------------------------------------------------------ shared timeline
 * Pitch, waveform and spectrogram panels share one time window: the same span, the
 * same playhead position and the same ruler, so they scroll in step and one moment
 * lines up across them. Dragging any ruler changes the span everywhere.
 * Panels that follow the song can also be dragged through it, and their playhead line
 * moved; seeks show at once everywhere (store.preview).
 * Also the canvas helpers every panel uses for its ruler and hover readout.
 */
import type React from "react";
import { api } from "./api";
import { songLoaded, songNow, songPlaying, type Feed } from "./feeds";
import { fmtClock } from "./music";
import { store } from "./store";

export const MIN_SECONDS = 1.5;
export const MAX_SECONDS = 30;
export const RULER_H = 18;
export const MONO = '"JetBrains Mono", "Cascadia Mono", Consolas, monospace';

/* ------------------------------------------------------------------ state */
const KEY = "singapp.timeline.v1";
export interface TimelineState {
  /** Seconds across the whole panel width. */
  seconds: number;
  /** In panels that follow the song: share of the width after the playhead, showing
   * what is coming (0 = playhead at the right edge). The user drags the playhead line. */
  ahead: number;
}

function load(): TimelineState {
  const def = { seconds: 8, ahead: 0.3 };
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    return { seconds: raw.seconds ?? def.seconds, ahead: raw.ahead ?? (raw.lookahead === false ? 0 : def.ahead) };
  } catch {
    return def;
  }
}

export const timeline: TimelineState = load();
const listeners = new Set<() => void>();
let snapshot = { ...timeline };

export function setTimeline(patch: Partial<TimelineState>, persist = true): void {
  Object.assign(timeline, patch);
  timeline.seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, timeline.seconds));
  timeline.ahead = Math.min(0.9, Math.max(0, timeline.ahead));
  snapshot = { ...timeline };
  if (persist) localStorage.setItem(KEY, JSON.stringify(timeline));
  listeners.forEach((l) => l());
}

/** For React controls (useSyncExternalStore); canvases read `timeline` directly. */
export const timelineStore = {
  subscribe: (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  get: () => snapshot,
};

/* ------------------------------------------------------------------ pixel <-> time */
export interface TimeFrame {
  /** Time at the playhead, on the feed's clock. */
  now: number;
  playX: number;
  /** The plot area this frame maps. */
  left: number;
  right: number;
  /** The panel follows the loaded song: it can be dragged through time and its playhead moved. */
  scrub: boolean;
  /** Pixels per second. */
  pps: number;
  /** Times at the left and right edges. */
  t0: number;
  t1: number;
  x(t: number): number;
  t(x: number): number;
  /** Song time of feed time t, or NaN when the song isn't running. */
  toSong(t: number): number;
  /** Ruler / readout label for feed time t. */
  label(t: number, step?: number): string;
}

/** Map this panel's plot area [left, right] for the current animation frame. */
export function timeFrame(feed: Feed, left: number, right: number): TimeFrame {
  const now = feed.now();
  // only the song has a future to show; my live voice ends at "now", at the right edge
  const scrub = feed.songClock && songLoaded();
  const ahead = scrub ? timeline.ahead : 0;
  const width = Math.max(1, right - left);
  const playX = right - (ahead ? width * ahead : Math.min(6, width * 0.01)); // ~6 px margin (units may be 0..1)
  const pps = width / timeline.seconds;
  // the mic runs on the engine clock: while the song plays its "now" is the song's now
  const songOffset = feed.songClock ? 0 : songPlaying() ? songNow() - now : NaN;
  const toSong = (t: number) => t + songOffset;
  return {
    now,
    playX,
    left,
    right,
    scrub,
    pps,
    t0: now - (playX - left) / pps,
    t1: now + (right - playX) / pps,
    x: (t) => playX + (t - now) * pps,
    t: (x) => now + (x - playX) / pps,
    toSong,
    label: (t, step = 1) => {
      const s = toSong(t);
      if (!Number.isNaN(s)) return fmtClock(s, step < 1);
      const d = Math.round((t - now) * 10) / 10;
      return d === 0 ? "now" : `${d > 0 ? "+" : ""}${d}s`;
    },
  };
}

/* ------------------------------------------------------------------ ruler */
const STEPS = [0.25, 0.5, 1, 2, 5, 10, 15, 30];

/** Ruler ticks across the frame, about `minPx` apart on screen (`pps`: screen pixels per second). */
export function ticks(f: TimeFrame, pps = f.pps, minPx = 56): { t: number; label: string }[] {
  const step = STEPS.find((s) => s * pps >= minPx) ?? 60;
  // song time: ticks on whole song seconds, scrolling; otherwise fixed around "now"
  const songAt = f.toSong(f.now);
  const base = Number.isNaN(songAt) ? f.now : f.now - (songAt - Math.floor(songAt / step) * step);
  const out = [];
  for (let n = Math.floor((f.t0 - base) / step); n <= Math.ceil((f.t1 - base) / step); n++) {
    const t = base + n * step;
    out.push({ t, label: f.label(t, step) });
  }
  return out;
}

/** Time ruler along the bottom of a panel: drag it to change the span, click to seek. */
export function drawRuler(ctx: CanvasRenderingContext2D, f: TimeFrame, left: number, right: number, y: number): void {
  ctx.fillStyle = "#0D0D10";
  ctx.fillRect(left, y, right - left, RULER_H);
  ctx.fillStyle = "rgba(255,255,255,0.06)";
  ctx.fillRect(left, y, right - left, 1);
  ctx.font = `9px ${MONO}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  for (const { t, label } of ticks(f)) {
    const x = Math.round(f.x(t));
    if (x < left + 12 || x > right - 12) continue;
    ctx.fillStyle = "rgba(255,255,255,0.18)";
    ctx.fillRect(x, y + 1, 1, 4);
    ctx.fillStyle = t > f.now + 1e-6 ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.38)";
    ctx.fillText(label, x, y + RULER_H / 2 + 2);
  }
  // playhead marker
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.beginPath();
  ctx.moveTo(f.playX - 4, y + 1);
  ctx.lineTo(f.playX + 4, y + 1);
  ctx.lineTo(f.playX, y + 6);
  ctx.fill();
  ctx.textAlign = "left";
}

/** Vertical playhead line through the plot. */
export function drawPlayhead(ctx: CanvasRenderingContext2D, f: TimeFrame, top: number, bottom: number): void {
  const px = Math.round(f.playX);
  const glow = ctx.createLinearGradient(px - 10, 0, px + 1, 0);
  glow.addColorStop(0, "rgba(255,255,255,0)");
  glow.addColorStop(1, "rgba(255,255,255,0.07)");
  ctx.fillStyle = glow;
  ctx.fillRect(px - 10, top, 11, bottom - top);
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.fillRect(px, top, 1.5, bottom - top);
}

/* ------------------------------------------------------------------ moving through the song */
/** Show the song at s seconds at once; `held` keeps it there (while a drag holds it). */
export function previewSong(s: number, held: boolean): number {
  const pos = Math.min(store.snap.transport.duration, Math.max(0, s));
  store.preview = { pos, at: performance.now(), held };
  return pos;
}

/** Jump the song to s seconds. Every panel and the song bar follow before the backend confirms. */
export function seekSong(s: number): void {
  if (!songLoaded() || !Number.isFinite(s)) return;
  const pos = previewSong(s, false);
  const at = store.preview.at;
  api
    .transport("seek", pos)
    .catch((err) => store.toast("error", err.message))
    .finally(() => {
      if (store.preview.at !== at) return; // a newer seek or drag took over
      store.preview = { pos: NaN, at: 0, held: false };
      store.set({ transport: { ...store.snap.transport, position: pos }, transportAt: at });
    });
}

/** Skip forward / back by ds seconds (the ±5 s buttons and arrow keys). */
export const skipSong = (ds: number) => seekSong(store.songPosition() + ds);

/** Drag the song like paper: the picture follows the pointer (drag right = earlier).
 * `pps`: screen pixels per second. */
export function songDrag(pps: number) {
  const s0 = store.songPosition();
  return {
    move: (dx: number) => previewSong(s0 - dx / pps, true),
    end: (dx: number) => seekSong(s0 - dx / pps),
  };
}

type PointerStart = { pointerId: number; clientX: number };

/** Follow one pointer drag: `move` gets the distance so far once it is more than a
 * click's wobble, `end` the final one. */
function follow(
  el: HTMLElement,
  e: PointerStart,
  move: (dx: number, ev: PointerEvent) => void,
  end: (dx: number, moved: boolean, ev: PointerEvent) => void,
): void {
  el.setPointerCapture(e.pointerId);
  const x0 = e.clientX;
  let moved = false;
  const onMove = (ev: PointerEvent) => {
    if (Math.abs(ev.clientX - x0) > 3) moved = true;
    if (moved) move(ev.clientX - x0, ev);
  };
  const onUp = (ev: PointerEvent) => {
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", onUp);
    end(ev.clientX - x0, moved, ev);
  };
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", onUp);
  el.addEventListener("pointercancel", onUp);
}

/** Pointer down on a ruler: horizontal drag zooms time (all panels), a plain click seeks. */
export function startRulerDrag(e: React.PointerEvent<HTMLElement>, f: TimeFrame): void {
  const el = e.currentTarget;
  const sec0 = timeline.seconds;
  follow(
    el,
    e,
    (dx) => setTimeline({ seconds: sec0 * Math.exp(-dx / 200) }, false), // left = more time
    (_, moved, ev) => {
      if (moved) setTimeline({}, true); // persist the final span
      else seekSong(f.toSong(f.t(ev.clientX - el.getBoundingClientRect().left)));
    },
  );
}

/** What a drag in the plot moves: the playhead line, or the song itself. */
export type Grip = "playhead" | "song";

/** The grip under x (plot coordinates), or null where the panel can't move time (my live voice). */
export function gripAt(f: TimeFrame, x: number, slop = 5): Grip | null {
  if (!f.scrub) return null;
  return Math.abs(x - f.playX) <= slop ? "playhead" : "song";
}

export const GRIP_CURSOR: Record<Grip, string> = { playhead: "col-resize", song: "grab" };
export const GRIP_HINT: Record<Grip, string> = {
  playhead: "Drag the white line: further left shows more of what is coming",
  song: "Drag sideways to move through the song (← → keys skip 5 s)",
};

/** Start dragging `grip`. `pps`: screen pixels per second; `aheadAt`: the playhead share
 * (TimelineState.ahead) for a pointer position, or null off the plot. */
export function startGripDrag(el: HTMLElement, e: PointerStart, grip: Grip, pps: number, aheadAt: (ev: PointerEvent) => number | null): void {
  if (grip === "playhead") {
    follow(
      el,
      e,
      (_, ev) => {
        const a = aheadAt(ev);
        if (a !== null) setTimeline({ ahead: a }, false);
      },
      () => setTimeline({}, true),
    );
    return;
  }
  const d = songDrag(pps);
  el.style.cursor = "grabbing";
  follow(el, e, d.move, (dx, moved) => {
    el.style.cursor = GRIP_CURSOR.song;
    if (moved) d.end(dx);
  });
}

/** `startGripDrag` for a flat panel whose plot is `f`. */
export function startPlotDrag(e: React.PointerEvent<HTMLElement>, f: TimeFrame, grip: Grip): void {
  const el = e.currentTarget;
  const left = el.getBoundingClientRect().left;
  startGripDrag(el, e, grip, f.pps, (ev) => (f.right - (ev.clientX - left)) / (f.right - f.left));
}

/** What the ruler does, for the canvas `title`. */
export const RULER_HINT = "Time ruler: drag left to see more time, right to see less (every panel follows); click to jump the song there";

/* ------------------------------------------------------------------ hover readout */
/** Crosshair at (x, y) with a small value box next to it (kept inside the plot).
 * `cross`: which crosshair lines to draw ("none" where the plot isn't flat, e.g. 3D). */
export function drawReadout(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  lines: string[],
  cross: "xy" | "x" | "none" = "xy",
): void {
  ctx.fillStyle = "rgba(255,255,255,0.28)";
  if (cross !== "none") ctx.fillRect(Math.round(x), 0, 1, h);
  if (cross === "xy") ctx.fillRect(0, Math.round(y), w, 1);
  if (cross === "none") {
    ctx.beginPath();
    ctx.arc(x, y, 3, 0, Math.PI * 2);
    ctx.fillStyle = "#FFFFFF";
    ctx.fill();
  }
  if (!lines.length) return;
  ctx.font = `11px ${MONO}`;
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  const lh = 15;
  const bw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 12;
  const bh = lines.length * lh + 8;
  const bx = x + 12 + bw > w ? x - 12 - bw : x + 12;
  const by = Math.min(h - bh - 2, Math.max(2, y + 12));
  ctx.fillStyle = "rgba(24,24,28,0.92)";
  ctx.beginPath();
  ctx.roundRect(bx, by, bw, bh, 4);
  ctx.fill();
  ctx.fillStyle = "#EDEDF2";
  lines.forEach((l, i) => ctx.fillText(l, bx + 6, by + 5 + i * lh));
}

/** A quiet message in an empty panel. */
export function drawHint(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  ctx.font = "12px Inter, Segoe UI, sans-serif";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillStyle = "rgba(255,255,255,0.4)";
  ctx.fillText(text, x, y);
}
