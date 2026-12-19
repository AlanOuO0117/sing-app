import { useRef } from "react";
import { feeds, specDb } from "../lib/feeds";
import { useHover, useRafCanvas } from "../lib/hooks";
import { fmtHz, hzToMidi, noteName } from "../lib/music";
import { drawReadout } from "../lib/timeline";
import type { Source } from "../lib/types";

const FMIN = 20;
const FMAX = 20000;
const DB_TOP = -6;
const DB_BOT = -96;
const RELEASE_DB_S = 42;
const GRID = [50, 100, 200, 500, 1000, 2000, 5000, 10000];
/** Columns to look back for the newest one: the mic's "now" runs ahead of its latest frame. */
const LOOKBACK = { mic: 8, singer: 1 };

interface Style {
  fillTop: string;
  fillMid: string;
  fillBot: string;
  glow: (a: number) => string;
  stroke: string;
}
const ME: Style = {
  fillTop: "rgba(168, 84, 255, 0.50)",
  fillMid: "rgba(112, 40, 210, 0.22)",
  fillBot: "rgba(60, 16, 120, 0.04)",
  glow: (a) => `rgba(150, 70, 255, ${a.toFixed(3)})`,
  stroke: "rgba(222, 222, 228, 0.92)",
};
const SINGER: Style = {
  fillTop: "rgba(238, 154, 53, 0.30)",
  fillMid: "rgba(238, 154, 53, 0.10)",
  fillBot: "rgba(238, 154, 53, 0.0)",
  glow: (a) => `rgba(238, 154, 53, ${(a * 0.6).toFixed(3)})`,
  stroke: "rgba(255, 186, 102, 0.95)",
};

export function SpectrumPanel({ a4, source }: { a4: number; source: Source | "both" }) {
  const disp = useRef<Record<Source, Float32Array>>({ mic: new Float32Array(0), singer: new Float32Array(0) });
  const [hover, hoverProps] = useHover<HTMLCanvasElement>();
  const src = useRef(source);
  src.current = source;

  const ref = useRafCanvas((ctx, w, h, dt) => {
    ctx.fillStyle = "#0A0A0C";
    ctx.fillRect(0, 0, w, h);
    const lx = Math.log(FMAX / FMIN);
    const xOf = (f: number) => (Math.log(f / FMIN) / lx) * w;
    const yOf = (db: number) => ((DB_TOP - db) / (DB_TOP - DB_BOT)) * h;

    // grid
    ctx.font = "9px ui-monospace, Consolas, monospace";
    ctx.textBaseline = "top";
    for (const f of GRID) {
      const x = Math.round(xOf(f)) + 0.5;
      ctx.fillStyle = "rgba(255,255,255,0.045)";
      ctx.fillRect(x, 0, 1, h);
      ctx.fillStyle = "rgba(255,255,255,0.22)";
      ctx.fillText(fmtHz(f), x + 3, h - 12);
    }
    for (let db = -24; db > DB_BOT; db -= 24) {
      ctx.fillStyle = "rgba(255,255,255,0.035)";
      ctx.fillRect(0, Math.round(yOf(db)) + 0.5, w, 1);
    }

    const draw = (key: Source, st: Style) => {
      const feed = feeds[key];
      const spec = feed.spec;
      const n = spec.width;
      if (!n || !feed.ready) return null;
      // the column at this feed's "now"; none (song stopped, mic silent) decays to the floor
      const o = feed.running ? spec.latest(feed.now(), LOOKBACK[key]) : -1;
      if (disp.current[key].length !== n) disp.current[key] = new Float32Array(n).fill(DB_BOT);
      const d = disp.current[key];
      const fall = RELEASE_DB_S * dt;
      for (let i = 0; i < n; i++) d[i] = Math.max(o >= 0 ? specDb(spec.data[o + i]) : DB_BOT, d[i] - fall, DB_BOT);
      const fAt = (i: number) => FMIN * Math.pow(FMAX / FMIN, i / (n - 1));
      const xs = new Float32Array(n);
      const ys = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        xs[i] = xOf(fAt(i));
        ys[i] = Math.min(h, Math.max(0, yOf(d[i])));
      }
      const curve = () => {
        ctx.moveTo(xs[0], ys[0]);
        for (let i = 1; i < n - 1; i++) ctx.quadraticCurveTo(xs[i], ys[i], (xs[i] + xs[i + 1]) / 2, (ys[i] + ys[i + 1]) / 2);
        ctx.lineTo(xs[n - 1], ys[n - 1]);
      };
      ctx.beginPath();
      curve();
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      const vg = ctx.createLinearGradient(0, 0, 0, h);
      vg.addColorStop(0, st.fillTop);
      vg.addColorStop(0.55, st.fillMid);
      vg.addColorStop(1, st.fillBot);
      ctx.fillStyle = vg;
      ctx.fill();
      const hg = ctx.createLinearGradient(0, 0, w, 0);
      for (let i = 0; i < n; i += 3) {
        const lvl = Math.min(1, Math.max(0, (d[i] - (DB_BOT + 30)) / 50));
        hg.addColorStop(Math.min(1, Math.max(0, xs[i] / w)), st.glow(lvl * lvl * 0.55));
      }
      ctx.fillStyle = hg;
      ctx.fill();
      ctx.beginPath();
      curve();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = st.stroke;
      ctx.lineJoin = "round";
      ctx.stroke();
      return d;
    };

    const s = src.current;
    let shown: Float32Array | null = null;
    if (s === "singer" || s === "both") shown = draw("singer", SINGER);
    if (s === "mic" || s === "both") shown = draw("mic", ME) ?? shown;

    if (s === "both") {
      ctx.font = "10px Inter, Segoe UI, sans-serif";
      ctx.textBaseline = "top";
      ctx.fillStyle = "rgba(205,170,255,0.9)";
      ctx.fillText("● Me", 10, 8);
      ctx.fillStyle = "rgba(255,186,102,0.95)";
      ctx.fillText("● Singer", 50, 8);
    }

    // hover readout: frequency (and note) under the cursor, the curve's level there, the cursor's level
    const m = hover.current;
    if (m) {
      const f = FMIN * Math.exp((m.x / w) * lx);
      const lines = [`${fmtHz(f)} Hz${f >= 27 && f <= 4200 ? "  " + noteName(hzToMidi(f, a4)) : ""}`];
      if (shown) {
        const n = shown.length;
        const i = Math.round((Math.log(f / FMIN) / lx) * (n - 1));
        lines.push(`level ${shown[Math.min(n - 1, Math.max(0, i))].toFixed(0)} dB`);
      }
      lines.push(`cursor ${(DB_TOP - (m.y / h) * (DB_TOP - DB_BOT)).toFixed(0)} dB`);
      drawReadout(ctx, m.x, m.y, w, h, lines);
    }
  });

  return (
    <canvas ref={ref} className="viz" style={{ cursor: "crosshair" }} {...hoverProps} />
  );
}
