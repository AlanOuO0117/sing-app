import { useEffect, useRef } from "react";
import { mic, singer, type Feed } from "../lib/feeds";
import { useHover, useRafCanvas } from "../lib/hooks";
import { hzToMidi, isBlack, midiToHz, noteName } from "../lib/music";
import {
  GRIP_CURSOR,
  GRIP_HINT,
  MONO,
  RULER_H,
  RULER_HINT,
  drawHint,
  drawPlayhead,
  drawReadout,
  drawRuler,
  gripAt,
  songDrag,
  startPlotDrag,
  startRulerDrag,
  timeFrame,
  type TimeFrame,
} from "../lib/timeline";
import type { AxisSide, PitchParams, Reference } from "../lib/types";

const ORANGE = "#EE9A35";
const ORANGE_EDGE = "#B86E1C";
const HARMONY = ["#4FD8C8", "#B794F6"]; // voice 2, voice 3
const BG = "#0A0A0C";
const GUTTER = 50; // label zone at each side that carries an axis
const MIN_SPAN = 7;
const MAX_SPAN = 61;
const HYST = 0.75; // semitones a note may wander before a new block starts
const MIN_NOTE = 0.06; // s
const MAX_GAP = 0.05; // s
const MIN_RUN = 6; // voiced points (25 ms) before a run is drawn: hides clicks and transients
const MIN_RUN_HARMONY = 14; // harmony lines must hold ~60 ms: real harmonies are sustained
const MAX_STEP = 2.5; // semitones between consecutive points; larger = detection jump, lift the pen
const MAX_POINTS = 16384; // pitch hops in view: 30 s at 240/s, plus margin

interface Props {
  params: PitchParams;
  onParams: (patch: Partial<PitchParams>) => void;
  a4: number;
  reference: Reference | null;
  showSingerContour: boolean;
}

/** Pitch points in view, reused every frame (no per-frame allocation). */
class Points {
  t = new Float64Array(MAX_POINTS);
  x = new Float64Array(MAX_POINTS);
  m = new Float64Array(MAX_POINTS); // lead, midi (NaN = silent)
  m2 = new Float64Array(MAX_POINTS); // harmony voices
  m3 = new Float64Array(MAX_POINTS);
  n = 0;

  /** Append hop k of `feed` at time t. */
  push(feed: Feed, k: number, t: number, f: TimeFrame, a4: number): void {
    const o = feed.pitch.at(k);
    if (o < 0 || this.n >= MAX_POINTS) return;
    const d = feed.pitch.data;
    const i = this.n++;
    this.t[i] = t;
    this.x[i] = f.x(t);
    this.m[i] = d[o] > 0 ? hzToMidi(d[o], a4) : NaN;
    this.m2[i] = d[o + 1] > 0 ? hzToMidi(d[o + 1], a4) : NaN;
    this.m3[i] = d[o + 2] > 0 ? hzToMidi(d[o + 2], a4) : NaN;
  }

  reverse(): void {
    for (const a of [this.t, this.x, this.m, this.m2, this.m3]) a.subarray(0, this.n).reverse();
  }

  /** Blank voiced runs too short to be singing. */
  dropShort(arr: Float64Array, minRun: number): void {
    for (let i = 0; i < this.n; ) {
      if (Number.isNaN(arr[i])) {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < this.n && !Number.isNaN(arr[j]) && this.t[j] - this.t[j - 1] < 0.03 && Math.abs(arr[j] - arr[j - 1]) <= MAX_STEP) j++;
      if (j - i < minRun) arr.fill(NaN, i, j);
      i = j;
    }
  }

  /** Index of the point nearest to time t within 30 ms, or -1. */
  near(t: number): number {
    let best = -1;
    for (let i = 0; i < this.n; i++) if (Math.abs(this.t[i] - t) < 0.03 && (best < 0 || Math.abs(this.t[i] - t) < Math.abs(this.t[best] - t))) best = i;
    return best;
  }
}

/** Fill `pts` with what the panel shows: one voice on its own clock, or (dual) my voice
 * placed at the song time I sang it, for the current take only. */
function collect(pts: Points, mode: PitchParams["mode"], f: TimeFrame, a4: number): void {
  pts.n = 0;
  if (mode !== "dual") {
    const feed = mode === "singer" ? singer : mic;
    if (!feed.ready) return;
    const s = feed.pitch;
    const last = s.index(feed.songClock ? f.t1 : f.now); // the singer's future is known
    for (let k = s.index(f.t0 - 0.2); k <= last; k++) pts.push(feed, k, s.time(k), f, a4);
    return;
  }
  // newest first, stopping where the song time stops following the engine time (a seek)
  const s = mic.pitch;
  const st = mic.songT;
  let prevSong = NaN;
  let prevK = 0;
  const kNow = s.index(mic.now());
  const kOldest = kNow - Math.min(MAX_POINTS, Math.ceil((f.now - f.t0 + 1) * s.rate)); // a take runs in step with the song
  for (let k = kNow; k > kOldest; k--) {
    const so = st.at(k);
    if (so < 0) {
      // "now" runs a little ahead of the newest frame; after that, a gap ends the take
      if (!Number.isNaN(prevSong) || kNow - k > s.rate * 0.3) break;
      continue;
    }
    const t = st.data[so];
    if (Number.isNaN(t)) continue;
    if (!Number.isNaN(prevSong) && Math.abs(prevSong - t - (prevK - k) / s.rate) > 0.1) break;
    prevSong = t;
    prevK = k;
    if (t < f.t0 - 0.2) break;
    if (t <= f.now + 0.05) pts.push(mic, k, t, f, a4);
  }
  pts.reverse();
}

/** Find the reference note sounding at time t (notes sorted by start). */
function noteAt(notes: [number, number, number][], t: number): [number, number, number] | null {
  let lo = 0;
  let hi = notes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid][0] <= t) lo = mid + 1;
    else hi = mid - 1;
  }
  const n = notes[hi];
  return n && t <= n[1] ? n : null;
}

const hasLeft = (a: AxisSide) => a !== "right";
const hasRight = (a: AxisSide) => a !== "left";

/** A drag in the plot moves the notes (up/down) or, in a panel that follows the song, the
 * song (sideways): the first few pixels decide which, so one gesture never does both. */
type Drag = {
  zone: "axis" | "pan";
  x0: number;
  y0: number;
  span0: number;
  center0: number;
  lock: "notes" | "time" | null;
  song: ReturnType<typeof songDrag> | null;
};
const PAN_HINT = "Drag up/down to scroll the notes";

export function PianoRoll({ params, onParams, a4, reference, showSingerContour }: Props) {
  // live view state (params are the persisted copy, synced when an interaction ends)
  const view = useRef({ center: params.center, target: params.center, span: params.span, manualUntil: 0 });
  const p = useRef(params);
  p.current = params;
  const stats = useRef({ cents: NaN, acc: NaN });
  const drag = useRef<Drag | null>(null);
  const geom = useRef({ w: 1, h: 1, laneH: 1 });
  const frame = useRef<TimeFrame | null>(null);
  const pts = useRef(new Points());
  const [hover, hoverProps] = useHover<HTMLCanvasElement>();

  const wasLocked = useRef(params.locked);
  useEffect(() => {
    const v = view.current;
    v.span = params.span;
    if (params.locked && !wasLocked.current) {
      // locking freezes the view exactly where it is now
      v.target = v.center;
      onParams({ center: Math.round(v.center * 2) / 2 });
    } else if (params.locked) {
      v.center = v.target = params.center;
    }
    wasLocked.current = params.locked;
  }, [params.span, params.locked, params.center]); // eslint-disable-line react-hooks/exhaustive-deps

  const ref = useRafCanvas((ctx, w, h, dt) => {
    const v = view.current;
    const prm = p.current;
    const mode = prm.mode;
    const dual = mode === "dual" && reference !== null;
    const clockFeed = mode === "mic" ? mic : singer; // dual follows the song
    const axL = hasLeft(prm.axis);
    const axR = hasRight(prm.axis);
    const plotL = axL ? GUTTER * 0.5 : 0;
    const plotR = w - (axR ? GUTTER : 0); // right edge of the time area
    const plotH = h - RULER_H;
    geom.current = { w, h, laneH: plotH / v.span };

    const f = timeFrame(clockFeed, plotL, plotR);
    frame.current = f;
    const now = f.now;
    const P = pts.current;
    collect(P, mode, f, a4);
    P.dropShort(P.m, MIN_RUN);
    P.dropShort(P.m2, MIN_RUN_HARMONY);
    P.dropShort(P.m3, MIN_RUN_HARMONY);

    // note being sung right now
    let curMidi = NaN;
    for (let i = P.n - 1; i >= 0; i--) {
      if (P.t[i] > now) continue;
      if (P.t[i] <= now - 0.15) break;
      if (!Number.isNaN(P.m[i])) {
        curMidi = P.m[i];
        break;
      }
    }
    const curNote = Number.isNaN(curMidi) ? null : Math.round(curMidi);
    const targetNote = dual && reference ? noteAt(reference.notes, now)?.[2] ?? null : null;

    // ---- vertical auto-follow (off when locked or while the user is dragging)
    if (!prm.locked && !drag.current && performance.now() > v.manualUntil) {
      let mn = Infinity;
      let mx = -Infinity;
      const see = (m: number) => {
        mn = Math.min(mn, m);
        mx = Math.max(mx, m);
      };
      for (let i = P.n - 1; i >= 0 && P.t[i] > now - 2.5; i--) if (!Number.isNaN(P.m[i]) && P.t[i] <= now) see(P.m[i]);
      if (dual && reference) for (const n of reference.notes) if (n[1] >= f.t0 && n[0] <= f.t1) see(n[2]);
      if (mn <= mx && (mn < v.center - v.span / 2 + 2 || mx > v.center + v.span / 2 - 2)) v.target = (mn + mx) / 2;
    }
    v.center += (v.target - v.center) * Math.min(1, dt * 4);

    const lo = v.center - v.span / 2;
    const laneH = plotH / v.span;
    const yOf = (m: number) => plotH - (m - lo) * laneH;

    // ---- grid
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, w, h);
    const nLo = Math.floor(lo) - 1;
    const nHi = Math.ceil(lo + v.span) + 1;
    if (curNote !== null) {
      ctx.fillStyle = "rgba(238,154,53,0.06)";
      ctx.fillRect(0, yOf(curNote + 0.5), w, laneH);
    }
    if (targetNote !== null && targetNote !== curNote) {
      ctx.fillStyle = "rgba(238,154,53,0.035)";
      ctx.fillRect(0, yOf(targetNote + 0.5), w, laneH);
    }
    for (let n = nLo; n <= nHi; n++) {
      const pc = ((n % 12) + 12) % 12;
      ctx.fillStyle = pc === 0 ? "rgba(255,255,255,0.085)" : "rgba(255,255,255,0.028)";
      ctx.fillRect(0, Math.round(yOf(n - 0.5)), w, 1);
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotR, plotH);
    ctx.clip();

    // ---- note blocks
    const block = (t0: number, t1: number, n: number, alpha = 1) => {
      const x0 = Math.max(0, f.x(t0));
      const x1 = Math.min(plotR, f.x(t1));
      if (x1 <= x0) return;
      const y = yOf(n + 0.5);
      const bh = Math.max(2, laneH - 2);
      const r = Math.min(3, bh / 3, (x1 - x0) / 2);
      ctx.globalAlpha = alpha;
      const g = ctx.createLinearGradient(0, y + 1, 0, y + 1 + bh);
      g.addColorStop(0, ORANGE);
      g.addColorStop(1, ORANGE_EDGE);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.roundRect(x0, y + 1, x1 - x0, bh, r);
      ctx.fill();
      ctx.globalAlpha = 1;
    };

    if (dual && reference) {
      for (const n of reference.notes) if (n[1] >= f.t0 - 0.5 && n[0] <= f.t1) block(n[0], n[1], n[2], n[0] > now ? 0.55 : 1);
      if (showSingerContour) {
        const hop = reference.hop;
        const i0 = Math.max(0, Math.floor((f.t0 - reference.t0) / hop));
        const i1 = Math.min(reference.midi.length - 1, Math.ceil((f.t1 - reference.t0) / hop));
        ctx.beginPath();
        let pen = false;
        let prev = 0;
        for (let i = i0; i <= i1; i++) {
          const m = reference.midi[i];
          if (m === null) {
            pen = false;
            continue;
          }
          if (pen && Math.abs(m - prev) > MAX_STEP) pen = false;
          prev = m;
          const x = f.x(reference.t0 + i * hop);
          if (pen) ctx.lineTo(x, yOf(m));
          else ctx.moveTo(x, yOf(m));
          pen = true;
        }
        ctx.strokeStyle = "rgba(255, 196, 120, 0.45)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    } else {
      // segment the lead contour into semitone blocks
      let cur: number | null = null;
      let start = 0;
      let end = 0;
      const flush = () => {
        if (cur !== null && end - start >= MIN_NOTE) block(start, end, cur, start > now ? 0.55 : 1);
      };
      for (let i = 0; i < P.n; i++) {
        const m = P.m[i];
        const t = P.t[i];
        if (Number.isNaN(m)) {
          if (cur !== null && t - end > MAX_GAP) {
            flush();
            cur = null;
          }
          continue;
        }
        if (cur !== null && Math.abs(m - cur) < HYST && t - end <= MAX_GAP + 0.01) {
          end = t;
          continue;
        }
        flush();
        cur = Math.round(m);
        start = t - 1 / 240;
        end = t;
      }
      flush();
    }

    // ---- contours: harmony voices first (under), lead on top
    const contour = (arr: Float64Array, color: string, width: number) => {
      ctx.beginPath();
      let pen = false;
      let lastT = -1;
      let lastM = 0;
      for (let i = 0; i < P.n; i++) {
        const m = arr[i];
        if (Number.isNaN(m)) {
          pen = false;
          continue;
        }
        if (pen && (P.t[i] - lastT > 0.03 || Math.abs(m - lastM) > MAX_STEP)) pen = false;
        lastM = m;
        if (pen) ctx.lineTo(P.x[i], yOf(m));
        else ctx.moveTo(P.x[i], yOf(m));
        pen = true;
        lastT = P.t[i];
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.stroke();
    };
    if (prm.harmony) {
      contour(P.m2, HARMONY[0], 1.4);
      contour(P.m3, HARMONY[1], 1.4);
    }
    ctx.shadowColor = "rgba(0,0,0,0.6)";
    ctx.shadowBlur = 2;
    contour(P.m, "rgba(255,255,255,0.95)", 1.6);
    ctx.shadowBlur = 0;
    ctx.restore();

    drawPlayhead(ctx, f, 0, plotH);

    // ---- note axes (left / right / both)
    const showNaturals = laneH >= 11;
    const drawAxis = (side: "left" | "right") => {
      const x0 = side === "left" ? 0 : w - GUTTER;
      const fade = side === "left" ? ctx.createLinearGradient(0, 0, GUTTER, 0) : ctx.createLinearGradient(w, 0, w - GUTTER, 0);
      fade.addColorStop(0, "rgba(10,10,12,0.96)");
      fade.addColorStop(0.55, "rgba(10,10,12,0.78)");
      fade.addColorStop(1, "rgba(10,10,12,0)");
      ctx.fillStyle = fade;
      ctx.fillRect(x0, 0, GUTTER, plotH);
      ctx.textBaseline = "middle";
      ctx.textAlign = side === "left" ? "left" : "right";
      const tx = side === "left" ? 10 : w - 10;
      for (let n = nLo; n <= nHi; n++) {
        if (isBlack(n) || n === curNote || n === targetNote) continue;
        const isC = ((n % 12) + 12) % 12 === 0;
        if (!isC && !showNaturals) continue;
        const y = yOf(n);
        if (y < 6 || y > plotH - 4) continue;
        ctx.font = `${isC ? 600 : 400} 9.5px ${MONO}`;
        ctx.fillStyle = isC ? "rgba(255,255,255,0.62)" : "rgba(255,255,255,0.24)";
        ctx.fillText(noteName(n), tx, y + 0.5);
      }
      const pill = (n: number, filled: boolean) => {
        const label = noteName(n);
        ctx.font = `700 10px ${MONO}`;
        const tw = ctx.measureText(label).width;
        const ph = Math.min(17, Math.max(13, laneH + 3));
        const y = yOf(n);
        const pw = tw + 11;
        const pxl = side === "left" ? 5 : w - 5 - pw;
        ctx.beginPath();
        ctx.roundRect(pxl, y - ph / 2, pw, ph, ph / 2);
        if (filled) {
          ctx.fillStyle = ORANGE;
          ctx.shadowColor = "rgba(238,154,53,0.55)";
          ctx.shadowBlur = 10;
          ctx.fill();
          ctx.shadowBlur = 0;
          ctx.fillStyle = "#1A1206";
        } else {
          ctx.fillStyle = "rgba(10,10,12,0.9)";
          ctx.fill();
          ctx.strokeStyle = "rgba(238,154,53,0.85)";
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = ORANGE;
        }
        ctx.textAlign = "left";
        ctx.fillText(label, pxl + 5.5, y + 0.5);
        ctx.textAlign = side === "left" ? "left" : "right";
      };
      if (targetNote !== null && targetNote !== curNote) pill(targetNote, false);
      if (curNote !== null) pill(curNote, true);
    };
    if (axL) drawAxis("left");
    if (axR) drawAxis("right");

    drawRuler(ctx, f, 0, w, plotH);

    // ---- HUD: current note, deviation, accuracy
    const st = stats.current;
    if (dual && reference) {
      let hits = 0;
      let total = 0;
      for (let i = 0; i < P.n; i++) {
        if (Number.isNaN(P.m[i]) || P.t[i] < now - 10) continue;
        const n = noteAt(reference.notes, P.t[i]);
        if (!n) continue;
        total++;
        if (Math.abs(P.m[i] - n[2]) <= 0.5) hits++;
      }
      st.acc = total > 24 ? hits / total : NaN;
      st.cents = !Number.isNaN(curMidi) && targetNote !== null ? (curMidi - targetNote) * 100 : NaN;
    } else {
      st.cents = Number.isNaN(curMidi) ? NaN : (curMidi - Math.round(curMidi)) * 100;
      st.acc = NaN;
    }
    const hx = axL ? GUTTER + 12 : 12;
    ctx.textBaseline = "top";
    let cursor = hx;
    const needs = mode === "mic" ? mic : mode === "singer" ? singer : !mic.ready ? mic : null;
    if (!Number.isNaN(curMidi)) {
      ctx.font = "600 15px Inter, Segoe UI, sans-serif";
      ctx.fillStyle = "#F2F2F5";
      ctx.fillText(noteName(curMidi), cursor, 10);
      cursor += ctx.measureText(noteName(curMidi)).width + 8;
      const c = st.cents;
      ctx.font = `12px ${MONO}`;
      ctx.fillStyle = Math.abs(c) <= 15 ? "#7CE08A" : Math.abs(c) <= 35 ? "#F2C14E" : "#FF6B6B";
      const ct = Number.isNaN(c) ? "" : `${c >= 0 ? "+" : ""}${c.toFixed(0)}¢`;
      ctx.fillText(ct, cursor, 12);
      cursor += ctx.measureText(ct).width + 10;
      ctx.fillStyle = "rgba(255,255,255,0.45)";
      const hzT = `${midiToHz(curMidi, a4).toFixed(1)} Hz`;
      ctx.fillText(hzT, cursor, 12);
      cursor += ctx.measureText(hzT).width + 14;
    } else if (needs && !needs.ready) {
      drawHint(ctx, needs.hint, hx, 12);
    }
    if (mode === "dual") {
      ctx.font = "11px Inter, Segoe UI, sans-serif";
      ctx.fillStyle = "rgba(255,255,255,0.55)";
      const accTxt = Number.isNaN(st.acc) ? "—" : `${Math.round(st.acc * 100)}%`;
      ctx.fillText(reference ? `on-pitch ${accTxt}` : "Load a separated song for dual overlay", Math.max(cursor, hx), 13);
    }

    // ---- hover: the note under the cursor, and what was sung at that moment
    const hv = hover.current;
    if (hv && hv.y < plotH && hv.x > plotL && hv.x < plotR && !drag.current) {
      const m = lo + (plotH - hv.y) / laneH;
      const t = f.t(hv.x);
      const lines = [`${noteName(m)}  ${midiToHz(m, a4).toFixed(1)} Hz`];
      const i = P.near(t);
      if (i >= 0 && !Number.isNaN(P.m[i])) {
        const c = (P.m[i] - Math.round(P.m[i])) * 100;
        lines.push(`${mode === "singer" ? "singer" : "you"}: ${noteName(P.m[i])} ${c >= 0 ? "+" : ""}${c.toFixed(0)}¢`);
      }
      const ref = dual && reference ? noteAt(reference.notes, t) : null;
      if (ref) lines.push(`singer: ${noteName(ref[2])}`);
      lines.push(f.label(t, 0.1));
      drawReadout(ctx, hv.x, hv.y, plotR, plotH, lines);
    }
  });

  // ---- pointer interaction: axis = zoom notes, ruler = time span / seek, playhead line =
  // how much is shown ahead, plot = scroll the notes or move through the song
  const zoneAt = (x: number, y: number): Drag["zone"] | "time" | "playhead" => {
    const { w, h } = geom.current;
    if (y > h - RULER_H) return "time";
    const ax = p.current.axis;
    if ((hasLeft(ax) && x < GUTTER) || (hasRight(ax) && x > w - GUTTER)) return "axis";
    return frame.current && gripAt(frame.current, x) === "playhead" ? "playhead" : "pan";
  };
  const local = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const commit = () => {
    const v = view.current;
    onParams({ span: Math.round(v.span), center: Math.round(v.target * 2) / 2 });
  };

  return (
    <canvas
      ref={ref}
      className="viz pitch-canvas"
      onPointerDown={(e) => {
        const { x, y } = local(e);
        const zone = zoneAt(x, y);
        const f = frame.current;
        if (zone === "time" || zone === "playhead") {
          if (f && zone === "time") startRulerDrag(e, f);
          else if (f) startPlotDrag(e, f, "playhead");
          return;
        }
        const v = view.current;
        e.currentTarget.setPointerCapture(e.pointerId);
        const song = zone === "pan" && f?.scrub ? songDrag(f.pps) : null;
        drag.current = { zone, x0: x, y0: y, span0: v.span, center0: v.target, lock: null, song };
      }}
      onPointerMove={(e) => {
        hoverProps.onPointerMove(e);
        const { x, y } = local(e);
        const el = e.currentTarget;
        const d = drag.current;
        if (!d) {
          if (e.buttons) return; // another drag (ruler, playhead) owns the pointer
          const z = zoneAt(x, y);
          const song = z === "pan" && frame.current?.scrub;
          el.style.cursor = z === "axis" ? "ns-resize" : z === "time" ? "ew-resize" : z === "playhead" ? GRIP_CURSOR.playhead : song ? GRIP_CURSOR.song : "crosshair";
          el.title =
            z === "time" ? RULER_HINT : z === "axis" ? "Drag up/down to zoom the note range" : z === "playhead" ? GRIP_HINT.playhead : song ? `${GRIP_HINT.song}. ${PAN_HINT}` : PAN_HINT;
          return;
        }
        const v = view.current;
        if (d.zone === "axis") {
          // drag up = zoom in (fewer notes), down = zoom out
          v.span = Math.min(MAX_SPAN, Math.max(MIN_SPAN, d.span0 * Math.exp((y - d.y0) / 160)));
          return;
        }
        const dx = x - d.x0;
        const dy = y - d.y0;
        if (!d.lock && Math.hypot(dx, dy) > 4) d.lock = d.song && Math.abs(dx) > Math.abs(dy) ? "time" : "notes";
        if (!d.lock) return;
        el.style.cursor = "grabbing";
        if (d.lock === "time") d.song?.move(dx);
        else {
          v.target = v.center = d.center0 + dy / geom.current.laneH;
          v.manualUntil = performance.now() + 4000;
        }
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        if (!d) return;
        drag.current = null;
        e.currentTarget.style.cursor = "crosshair";
        if (d.lock === "time") d.song?.end(local(e).x - d.x0);
        else commit();
      }}
      onPointerLeave={hoverProps.onPointerLeave}
      onWheel={(e) => {
        const v = view.current;
        if (e.ctrlKey) v.span = Math.min(MAX_SPAN, Math.max(MIN_SPAN, v.span + Math.sign(e.deltaY) * 2));
        else {
          v.target += -Math.sign(e.deltaY) * 2;
          v.manualUntil = performance.now() + 4000;
        }
        commit();
      }}
      onDoubleClick={() => {
        view.current.manualUntil = 0;
        onParams({ span: 25, locked: false });
      }}
    />
  );
}
