import { useRef } from "react";
import { useRafCanvas } from "../lib/hooks";
import { hzToMidi, noteName } from "../lib/music";
import { feeds } from "../lib/feeds";
import { drawHint } from "../lib/timeline";
import type { Source } from "../lib/types";

const MONO = '"JetBrains Mono", "Cascadia Mono", Consolas, monospace';
const ORANGE = "#EE9A35";

/** Cents meter for the lead voice of one source, with any harmony voices listed. */
export function TunerPanel({ source, a4 }: { source: Source; a4: number }) {
  const needle = useRef(0); // smoothed cents
  const hold = useRef({ midi: NaN, at: 0 });

  const ref = useRafCanvas((ctx, w, h, dt) => {
    const feed = feeds[source];
    ctx.fillStyle = "#0A0A0C";
    ctx.fillRect(0, 0, w, h);
    if (!feed.ready) drawHint(ctx, feed.hint, 10, 10);

    // latest voiced lead (+ harmonies) within the last 120 ms
    let midi = NaN;
    const extra: number[] = [];
    const s = feed.pitch;
    const kNow = s.index(feed.now());
    for (let k = kNow; feed.running && k > kNow - 0.12 * s.rate; k--) {
      const o = s.at(k);
      if (o < 0 || !(s.data[o] > 0)) continue;
      midi = hzToMidi(s.data[o], a4);
      if (s.data[o + 1] > 0) extra.push(hzToMidi(s.data[o + 1], a4));
      if (s.data[o + 2] > 0) extra.push(hzToMidi(s.data[o + 2], a4));
      break;
    }
    const hd = hold.current;
    if (!Number.isNaN(midi)) {
      hd.midi = midi;
      hd.at = performance.now();
    }
    const active = performance.now() - hd.at < 600;
    const m = hd.midi;
    const cents = Number.isNaN(m) ? 0 : (m - Math.round(m)) * 100;
    needle.current += ((active ? cents : 0) - needle.current) * Math.min(1, dt * 14);

    const cx = w / 2;
    const r = Math.max(30, Math.min(w * 0.42, h * 0.62));
    const cy = Math.min(h - 18, h * 0.28 + r);
    const a0 = Math.PI * 1.2;
    const a1 = Math.PI * 1.8;
    const angOf = (c: number) => a0 + ((c + 50) / 100) * (a1 - a0);

    // zones: in tune (green), close (amber), off (red)
    const zone = (c0: number, c1: number, color: string) => {
      ctx.beginPath();
      ctx.arc(cx, cy, r, angOf(c0), angOf(c1));
      ctx.strokeStyle = color;
      ctx.lineWidth = 6;
      ctx.lineCap = "butt";
      ctx.stroke();
    };
    zone(-50, -25, "rgba(255,107,107,0.35)");
    zone(-25, -10, "rgba(242,193,78,0.4)");
    zone(-10, 10, "rgba(124,224,138,0.55)");
    zone(10, 25, "rgba(242,193,78,0.4)");
    zone(25, 50, "rgba(255,107,107,0.35)");
    ctx.font = `9px ${MONO}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const c of [-50, -25, 0, 25, 50]) {
      const a = angOf(c);
      ctx.fillStyle = "rgba(255,255,255,0.35)";
      ctx.fillText(`${c > 0 ? "+" : ""}${c}`, cx + Math.cos(a) * (r + 16), cy + Math.sin(a) * (r + 16));
      ctx.fillStyle = "rgba(255,255,255,0.25)";
      ctx.fillRect(cx + Math.cos(a) * (r - 10) - 0.5, cy + Math.sin(a) * (r - 10) - 0.5, 1.5, 1.5);
    }

    // needle
    const a = angOf(Math.max(-50, Math.min(50, needle.current)));
    const inTune = Math.abs(needle.current) <= 10;
    ctx.strokeStyle = active ? (inTune ? "#7CE08A" : ORANGE) : "rgba(255,255,255,0.2)";
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(a) * (r - 4), cy + Math.sin(a) * (r - 4));
    ctx.stroke();
    ctx.fillStyle = "#EDEDF2";
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fill();

    // note name + readouts
    const big = Math.max(18, Math.min(54, r * 0.42));
    ctx.font = `700 ${big}px Inter, Segoe UI, sans-serif`;
    ctx.fillStyle = active ? "#F4F4F7" : "rgba(255,255,255,0.25)";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(Number.isNaN(m) ? "—" : noteName(m), cx, cy - r * 0.28);
    ctx.font = `12px ${MONO}`;
    ctx.fillStyle = active ? (inTune ? "#7CE08A" : Math.abs(cents) <= 25 ? "#F2C14E" : "#FF6B6B") : "rgba(255,255,255,0.25)";
    ctx.fillText(active ? `${cents >= 0 ? "+" : ""}${cents.toFixed(0)}¢` : "listening…", cx, cy - r * 0.28 + 18);
    if (active && extra.length) {
      ctx.font = `11px ${MONO}`;
      ctx.fillStyle = "rgba(79,216,200,0.9)";
      ctx.fillText(`harmony ${extra.map((x) => noteName(x)).join(" · ")}`, cx, Math.min(h - 8, cy + 18));
    }
    ctx.textAlign = "left";
  });

  return <canvas ref={ref} className="viz" />;
}
