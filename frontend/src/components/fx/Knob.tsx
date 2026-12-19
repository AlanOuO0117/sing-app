import { useEffect, useRef, useState } from "react";
import { tipLock } from "./Tip";

export interface KnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  def: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
  log?: boolean; // logarithmic travel (frequencies, times)
  bipolar?: boolean; // arc grows from the middle (gains, tone)
  size?: number;
  disabled?: boolean;
  step?: number;
}

const A0 = -135;
const A1 = 135;

function toT(v: number, min: number, max: number, log?: boolean): number {
  if (log) return Math.log(v / min) / Math.log(max / min);
  return (v - min) / (max - min);
}
function fromT(t: number, min: number, max: number, log?: boolean): number {
  t = Math.min(1, Math.max(0, t));
  if (log) return min * Math.pow(max / min, t);
  return min + t * (max - min);
}
function polar(cx: number, cy: number, r: number, deg: number): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
function arc(cx: number, cy: number, r: number, a: number, b: number): string {
  if (Math.abs(b - a) < 0.01) return "";
  const [x0, y0] = polar(cx, cy, r, Math.min(a, b));
  const [x1, y1] = polar(cx, cy, r, Math.max(a, b));
  const large = Math.abs(b - a) > 180 ? 1 : 0;
  return `M${x0},${y0} A${r},${r} 0 ${large} 1 ${x1},${y1}`;
}

/**
 * Rotary knob. Drag up/down (or left/right) to turn; hold Shift for fine control;
 * double-click to reset to the default; arrow keys work when focused.
 */
export function Knob({ label, value, min, max, def, onChange, format, log, bipolar, size = 52, disabled, step }: KnobProps) {
  const [local, setLocal] = useState<number | null>(null);
  const [active, setActive] = useState(false);
  const drag = useRef<{ x: number; y: number; t: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const shown = local ?? value;
  const t = Math.min(1, Math.max(0, toT(shown, min, max, log)));
  const angle = A0 + t * (A1 - A0);
  const mid = bipolar ? A0 + toT(0, min, max, log) * (A1 - A0) : A0;
  const c = size / 2;
  const r = size / 2 - 5;
  const [px, py] = polar(c, c, r - 7, angle);

  useEffect(() => {
    if (!drag.current) setLocal(null);
  }, [value]);

  const set = (v: number) => {
    if (step) v = Math.round(v / step) * step;
    v = Math.min(max, Math.max(min, v));
    setLocal(v);
    onChange(v);
  };
  const setRef = useRef(set);
  setRef.current = set;
  const tRef = useRef(t);
  tRef.current = t;

  // Mouse wheel over the knob turns it (a native listener: React's is passive and
  // can't stop the panel from scrolling at the same time).
  useEffect(() => {
    const el = wrap.current;
    if (!el || disabled) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      // advance our own copy: fast notches arrive before React re-renders
      const nt = Math.min(1, Math.max(0, tRef.current + dir * (e.shiftKey ? 0.005 : 0.025)));
      tRef.current = nt;
      setRef.current(fromT(nt, min, max, log));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [disabled, min, max, log]);

  return (
    <div
      ref={wrap}
      className={`knob-wrap ${disabled ? "off" : ""} ${active ? "active" : ""}`}
      title="Drag up/down · scroll · Shift = fine · double-click = reset"
      onPointerDown={(e) => {
        if (disabled || e.button !== 0) return;
        e.preventDefault();
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, t };
        tipLock.dragging = true;
        setActive(true);
        (e.currentTarget.querySelector("svg") as SVGSVGElement | null)?.focus();
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        // incremental, so pressing or releasing Shift mid-drag never jumps
        const fine = e.shiftKey ? 0.1 : 1;
        const delta = (d.y - e.clientY + (e.clientX - d.x)) / 140;
        const nt = Math.min(1, Math.max(0, d.t + delta * fine));
        d.t = nt;
        d.x = e.clientX;
        d.y = e.clientY;
        set(fromT(nt, min, max, log));
      }}
      onPointerUp={(e) => {
        if (!drag.current) return;
        drag.current = null;
        tipLock.dragging = false;
        setActive(false);
        (e.currentTarget as Element).releasePointerCapture(e.pointerId);
      }}
      onDoubleClick={() => !disabled && set(def)}
    >
      <svg
        width={size}
        height={size}
        className="fx-knob"
        tabIndex={disabled ? -1 : 0}
        role="slider"
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={shown}
        onKeyDown={(e) => {
          if (disabled) return;
          const k = e.key;
          if (k !== "ArrowUp" && k !== "ArrowDown" && k !== "ArrowLeft" && k !== "ArrowRight") return;
          e.preventDefault();
          const dir = k === "ArrowUp" || k === "ArrowRight" ? 1 : -1;
          set(fromT(t + dir * (e.shiftKey ? 0.005 : 0.03), min, max, log));
        }}
      >
        <path d={arc(c, c, r, A0, A1)} className="knob-track" />
        <path d={arc(c, c, r, mid, angle)} className="knob-val" />
        <circle cx={c} cy={c} r={r - 4} className="knob-body" />
        <line x1={c} y1={c} x2={px} y2={py} className="knob-ptr" />
      </svg>
      <div className="knob-label">{label}</div>
      <div className="knob-value mono">{format ? format(shown) : shown.toFixed(2)}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ formatters */
export const fmt = {
  pct: (v: number) => `${Math.round(v * 100)}%`,
  db: (v: number) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`,
  hz: (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)} kHz` : `${Math.round(v)} Hz`),
  ms: (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`),
  ratio: (v: number) => `${v.toFixed(1)}:1`,
  num: (v: number) => v.toFixed(2),
  rate: (v: number) => `${v.toFixed(2)} Hz`,
  tone: (v: number) => (Math.abs(v) < 0.02 ? "Neutral" : v < 0 ? `Warm ${Math.round(-v * 100)}%` : `Bright ${Math.round(v * 100)}%`),
};
