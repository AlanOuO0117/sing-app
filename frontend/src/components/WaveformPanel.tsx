import { useRef } from "react";
import { feeds, type Feed } from "../lib/feeds";
import { useHover, useRafCanvas } from "../lib/hooks";
import { METER_ZONES, PeakMeter, meterFrac } from "../lib/meter";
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
  startPlotDrag,
  startRulerDrag,
  timeFrame,
  type TimeFrame,
} from "../lib/timeline";
import type { Source } from "../lib/types";

const BG = "#0A0A0C";
const METER_W = 30; // level meter strip on the right
const METER_TOP = 34; // below the panel's Me / Singer switch
const METER_HINT = "Level meter: how loud this voice is at the playhead. The white line holds the loudest moment for 1.5 s.";
/** dB from silence (centre line) to full scale (edge): -54 dBFS -> 0, 0 dBFS -> 1, so quiet singing still shows. */
const DB_RANGE = 54;
const DB_MARKS = [0, -6, -12, -24, -36, -48];

// tone 0 (warm, low-mid fundamentals) -> 1 (cool, harmonics / sibilance)
const STOPS: [number, number, number, number][] = [
  [0.0, 255, 186, 92],
  [0.3, 244, 150, 70],
  [0.55, 214, 104, 196],
  [0.75, 150, 92, 255],
  [1.0, 84, 150, 255],
];
function toneColor(t: number): string {
  for (let i = 1; i < STOPS.length; i++) {
    if (t <= STOPS[i][0]) {
      const a = STOPS[i - 1];
      const b = STOPS[i];
      const k = (t - a[0]) / (b[0] - a[0]);
      const c = (j: number) => Math.round(a[j] + (b[j] - a[j]) * k);
      return `rgb(${c(1)},${c(2)},${c(3)})`;
    }
  }
  return "rgb(84,150,255)";
}
const TONES = Array.from({ length: 64 }, (_, i) => toneColor(i / 63));

const toDb = (a: number) => 20 * Math.log10(Math.max(1e-6, Math.abs(a)));
/** Height (0..1 of the half-plot) of an amplitude on the dB scale. */
const heightOf = (a: number) => Math.max(0, 1 + toDb(a) / DB_RANGE);

/** Peak level (dBFS) of the last 50 ms before the playhead; silence when the voice isn't sounding. */
function levelNow(feed: Feed): number {
  const s = feed.wave;
  if (!feed.running || !s.width) return -120;
  const now = feed.now();
  let peak = 0;
  for (let k = s.index(now - 0.05); k <= s.index(now); k++) {
    const o = s.at(k);
    if (o >= 0) peak = Math.max(peak, -s.data[o], s.data[o + 1]);
  }
  return peak > 0 ? toDb(peak) : -120;
}

/** Vertical level meter in [x, x + w] from top to bottom, scale marks on its left
 * (only those with room for their label), the level as a number underneath. */
function drawMeter(ctx: CanvasRenderingContext2D, m: PeakMeter, x: number, top: number, bottom: number, valueY: number): void {
  const barX = x + 16;
  const barW = 8;
  const h = bottom - top;
  if (h < 24) return;
  const yOf = (frac: number) => bottom - frac * h;
  const lit = meterFrac(m.shown);
  for (const [a, b, track, on] of METER_ZONES) {
    ctx.fillStyle = track;
    ctx.fillRect(barX, yOf(b), barW, (b - a) * h);
    if (lit > a) {
      ctx.fillStyle = on;
      ctx.fillRect(barX, yOf(Math.min(lit, b)), barW, (Math.min(lit, b) - a) * h);
    }
  }
  if (m.hold > -90) {
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.fillRect(barX - 1, Math.round(yOf(meterFrac(m.hold))), barW + 2, 1.5);
  }
  ctx.font = `8px ${MONO}`;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  let lastY = -Infinity;
  for (const db of DB_MARKS) {
    const y = yOf(meterFrac(db));
    if (y - lastY < 11) continue;
    lastY = y;
    ctx.fillStyle = "rgba(255,255,255,0.3)";
    ctx.fillText(`${-db}`, barX - 3, y);
  }
  ctx.textAlign = "center";
  ctx.fillStyle = m.hold > -90 ? "rgba(255,255,255,0.6)" : "rgba(255,255,255,0.25)";
  ctx.fillText(m.hold > -90 ? `${Math.round(m.hold)}` : "—", x + METER_W / 2, valueY);
  ctx.textAlign = "left";
}

export function WaveformPanel({ source }: { source: Source }) {
  const [hover, hoverProps] = useHover<HTMLCanvasElement>();
  const frame = useRef<TimeFrame | null>(null);
  const meter = useRef(new PeakMeter());

  const ref = useRafCanvas((ctx, w, h) => {
    const feed = feeds[source];
    const plotR = w - METER_W;
    const plotH = h - RULER_H;
    const mid = plotH / 2;
    const amp = plotH * 0.46;
    const f = timeFrame(feed, 0, plotR);
    frame.current = f;

    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#0D0D10";
    ctx.fillRect(plotR, 0, METER_W, h);

    // dB grid (hover reads the level; the meter carries the scale)
    ctx.fillStyle = "rgba(255,255,255,0.045)";
    for (const db of DB_MARKS) {
      const off = (1 + db / DB_RANGE) * amp;
      ctx.fillRect(0, Math.round(mid - off), plotR, 1);
      ctx.fillRect(0, Math.round(mid + off), plotR, 1);
    }
    ctx.fillStyle = "rgba(255,255,255,0.08)";
    ctx.fillRect(0, Math.round(mid), plotR, 1);

    // one column per pixel: min/max of the hops that fall in it, coloured by tone
    const s = feed.wave;
    if (feed.ready && s.width) {
      const d = s.data;
      let kA = s.index(f.t(0));
      for (let px = 0; px < plotR; px++) {
        const kB = Math.max(kA + 1, s.index(f.t(px + 1)));
        let mn = 0;
        let mx = 0;
        let tone = 0;
        let n = 0;
        for (let k = kA; k < kB; k++) {
          const o = s.at(k);
          if (o < 0) continue;
          if (d[o] < mn) mn = d[o];
          if (d[o + 1] > mx) mx = d[o + 1];
          tone += d[o + 2];
          n++;
        }
        kA = kB;
        if (!n) continue;
        const top = mid - heightOf(mx) * amp;
        const bot = mid + heightOf(mn) * amp;
        ctx.fillStyle = TONES[Math.round(Math.min(1, Math.max(0, tone / n)) * 63)];
        ctx.fillRect(px, top, 1, Math.max(1.2, bot - top));
      }
    }

    drawPlayhead(ctx, f, 0, plotH);
    drawRuler(ctx, f, 0, plotR, plotH);
    meter.current.update(levelNow(feed));
    drawMeter(ctx, meter.current, plotR, METER_TOP, plotH - 4, plotH + RULER_H / 2);
    if (!feed.ready) drawHint(ctx, feed.hint, 12, 10);

    // hover: level at the cursor height, the actual peak at that moment, and the time
    const m = hover.current;
    if (m && m.x < plotR && m.y < plotH) {
      const t = f.t(m.x);
      const level = (Math.abs(m.y - mid) / amp - 1) * DB_RANGE;
      const lines = [`${level > -DB_RANGE ? level.toFixed(1) : "-∞"} dB`, f.label(t, 0.1)];
      const o = s.width ? s.at(s.index(t)) : -1;
      if (o >= 0) lines.splice(1, 0, `peak ${toDb(Math.max(-s.data[o], s.data[o + 1])).toFixed(1)} dB`);
      drawReadout(ctx, m.x, m.y, plotR, plotH, lines);
    }
  });

  return (
    <canvas
      ref={ref}
      className="viz"
      onPointerMove={(e) => {
        hoverProps.onPointerMove(e);
        const el = e.currentTarget;
        const m = hover.current;
        const f = frame.current;
        if (!m || !f || e.buttons) return;
        const inMeter = m.x >= f.right;
        const inRuler = !inMeter && m.y > el.clientHeight - RULER_H;
        const grip = inMeter || inRuler ? null : gripAt(f, m.x);
        el.style.cursor = inRuler ? "ew-resize" : grip ? GRIP_CURSOR[grip] : "crosshair";
        el.title = inMeter ? METER_HINT : inRuler ? RULER_HINT : grip ? GRIP_HINT[grip] : "";
      }}
      onPointerLeave={hoverProps.onPointerLeave}
      onPointerDown={(e) => {
        const m = hover.current;
        const f = frame.current;
        if (!m || !f || m.x >= f.right) return;
        if (m.y > e.currentTarget.clientHeight - RULER_H) startRulerDrag(e, f);
        else {
          const grip = gripAt(f, m.x);
          if (grip) startPlotDrag(e, f, grip);
        }
      }}
    />
  );
}
