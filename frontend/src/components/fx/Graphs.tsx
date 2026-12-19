/**
 * Visual editors for the Pro panel: drag the dots instead of turning knobs.
 * EQ curve (with your live voice spectrum behind it), Gate + Compressor transfer
 * curve (with your live level), Echo repeats, and the Reverb tail.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { fmtHz } from "../../lib/music";
import { mic } from "../../lib/feeds";
import { meters, visuals } from "../../lib/store";
import type { FxParams } from "../../lib/types";
import { Tip, tipLock } from "./Tip";

type Send = (patch: { params: Record<string, number | boolean> }) => void;

/* ------------------------------------------------------------------ shared helpers */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [w, setW] = useState(360);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(200, el.clientWidth)));
    ro.observe(el);
    setW(Math.max(200, el.clientWidth));
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Parameters with local overrides while a dot is being dragged (no lag, no jumps). */
function useLocalParams(p: FxParams, send: Send) {
  const [local, setLocal] = useState<Record<string, number>>({});
  const dragging = useRef(false);
  useEffect(() => {
    if (!dragging.current) setLocal({});
  }, [p]);
  const v = (k: string) => (k in local ? local[k] : Number(p[k]));
  const set = (patch: Record<string, number>) => {
    setLocal((l) => ({ ...l, ...patch }));
    send({ params: patch });
  };
  return { v, set, dragging };
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Start a pointer drag on an SVG; `move` gets coordinates inside the SVG. */
function startDrag(e: React.PointerEvent, svg: SVGSVGElement | null, dragging: { current: boolean }, move: (x: number, y: number, shift: boolean) => void) {
  if (!svg || e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const r = svg.getBoundingClientRect();
  dragging.current = true;
  tipLock.dragging = true;
  const onMove = (ev: PointerEvent) => move(ev.clientX - r.left, ev.clientY - r.top, ev.shiftKey);
  const onUp = () => {
    dragging.current = false;
    tipLock.dragging = false;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
}

function GraphFrame({ tip, hint, children, off }: { tip: string; hint: string; children: ReactNode; off?: boolean }) {
  return (
    <div className={`fx-graph ${off ? "off" : ""}`}>
      {children}
      <div className="fx-graph-hint">
        <span>{hint}</span>
        <Tip id={tip}>
          <span className="fx-graph-info">ⓘ</span>
        </Tip>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ EQ maths (same filters as the engine) */
type Biquad = [number, number, number, number, number, number]; // b0 b1 b2 a0 a1 a2

function lowShelf(f0: number, db: number, q: number, fs: number): Biquad {
  const A = Math.pow(10, db / 40);
  const w = (2 * Math.PI * f0) / fs;
  const c = Math.cos(w);
  const al = Math.sin(w) / (2 * q);
  const s = 2 * Math.sqrt(A) * al;
  return [A * (A + 1 - (A - 1) * c + s), 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - s), A + 1 + (A - 1) * c + s, -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - s];
}
function highShelf(f0: number, db: number, q: number, fs: number): Biquad {
  const A = Math.pow(10, db / 40);
  const w = (2 * Math.PI * f0) / fs;
  const c = Math.cos(w);
  const al = Math.sin(w) / (2 * q);
  const s = 2 * Math.sqrt(A) * al;
  return [A * (A + 1 + (A - 1) * c + s), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - s), A + 1 - (A - 1) * c + s, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - s];
}
function peak(f0: number, db: number, q: number, fs: number): Biquad {
  const A = Math.pow(10, db / 40);
  const w = (2 * Math.PI * f0) / fs;
  const c = Math.cos(w);
  const al = Math.sin(w) / (2 * q);
  return [1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A];
}
function highPass1(f0: number, fs: number): Biquad {
  const n = Math.tan((Math.PI * f0) / fs);
  return [1, -1, 0, n + 1, n - 1, 0];
}
function magDb([b0, b1, b2, a0, a1, a2]: Biquad, f: number, fs: number): number {
  const w = (2 * Math.PI * f) / fs;
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2;
  const ni = -(b1 * s1 + b2 * s2);
  const dr = a0 + a1 * c1 + a2 * c2;
  const di = -(a1 * s1 + a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / Math.max(1e-30, dr * dr + di * di));
}

const F_LO = 20;
const F_HI = 20000;
const EQ_DB = 15;

export function EqGraph({ p, send, sr }: { p: FxParams; send: Send; sr: number }) {
  const [wrap, w] = useWidth<HTMLDivElement>();
  const svg = useRef<SVGSVGElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const { v, set, dragging } = useLocalParams(p, send);
  const h = 170;
  const fs = sr || 48000;
  const fx = (f: number) => (Math.log(f / F_LO) / Math.log(F_HI / F_LO)) * w;
  const xf = (x: number) => F_LO * Math.pow(F_HI / F_LO, clamp(x / w, 0, 1));
  const yDb = (db: number) => h / 2 - (db / EQ_DB) * (h / 2 - 12);
  const dbY = (y: number) => ((h / 2 - y) / (h / 2 - 12)) * EQ_DB;
  const on = Boolean(p["eq.on"]);

  const bands = {
    hp: highPass1(v("eq.lowcut_hz"), fs),
    low: lowShelf(v("eq.low_hz"), v("eq.low_db"), 0.707, fs),
    mid: peak(v("eq.mid_hz"), v("eq.mid_db"), v("eq.mid_q"), fs),
    high: highShelf(v("eq.high_hz"), v("eq.high_db"), 0.707, fs),
  };
  const N = 220;
  const pts: string[] = [];
  const bandPts: Record<string, string[]> = { low: [], mid: [], high: [] };
  for (let i = 0; i <= N; i++) {
    const f = F_LO * Math.pow(F_HI / F_LO, i / N);
    if (f >= fs / 2) break;
    const lo = magDb(bands.low, f, fs);
    const mi = magDb(bands.mid, f, fs);
    const hi = magDb(bands.high, f, fs);
    const total = 2 * magDb(bands.hp, f, fs) + lo + mi + hi;
    const x = fx(f).toFixed(1);
    pts.push(`${x},${clamp(yDb(total), 0, h).toFixed(1)}`);
    bandPts.low.push(`${x},${yDb(lo).toFixed(1)}`);
    bandPts.mid.push(`${x},${yDb(mi).toFixed(1)}`);
    bandPts.high.push(`${x},${yDb(hi).toFixed(1)}`);
  }
  const line = pts.join(" ");
  const area = `0,${yDb(0)} ${line} ${fx(Math.min(F_HI, fs / 2 - 1))},${yDb(0)}`;

  // live voice spectrum behind the curve
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    let raf = 0;
    let disp = new Float32Array(0);
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (visuals.hidden) return;
      const dpr = window.devicePixelRatio || 1;
      const cw = c.clientWidth;
      const ch = c.clientHeight;
      if (c.width !== Math.round(cw * dpr)) c.width = Math.round(cw * dpr);
      if (c.height !== Math.round(ch * dpr)) c.height = Math.round(ch * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      const spec = mic.lastSpectrum;
      const n = spec.length;
      if (!n) return;
      if (disp.length !== n) disp = new Float32Array(n).fill(-100);
      const fresh = performance.now() - mic.arrival < 300;
      for (let i = 0; i < n; i++) disp[i] = Math.max(fresh ? spec[i] : -100, disp[i] - 0.8);
      ctx.beginPath();
      ctx.moveTo(0, ch);
      for (let i = 0; i < n; i++) {
        const f = 20 * Math.pow(1000, i / (n - 1));
        const x = (Math.log(f / F_LO) / Math.log(F_HI / F_LO)) * cw;
        const y = ch - clamp((disp[i] + 96) / 90, 0, 1) * ch * 0.9;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(cw, ch);
      ctx.closePath();
      ctx.fillStyle = "rgba(154, 92, 255, 0.16)";
      ctx.fill();
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const node = (key: "lowcut" | "low" | "mid" | "high") => {
    const cfg = {
      lowcut: { f: v("eq.lowcut_hz"), db: 2 * magDb(bands.hp, v("eq.lowcut_hz"), fs), color: "#7fb4ff", label: "Low cut" },
      low: { f: v("eq.low_hz"), db: v("eq.low_db"), color: "#6fd88a", label: "Low" },
      mid: { f: v("eq.mid_hz"), db: v("eq.mid_db"), color: "#ee9a35", label: "Mid" },
      high: { f: v("eq.high_hz"), db: v("eq.high_db"), color: "#ff7ab6", label: "High" },
    }[key];
    const x = fx(cfg.f);
    const y = yDb(cfg.db);
    const drag = (e: React.PointerEvent) =>
      startDrag(e, svg.current, dragging, (mx, my) => {
        const f = xf(mx);
        const g = clamp(Math.round(dbY(my) * 10) / 10, -12, 12);
        if (key === "lowcut") set({ "eq.lowcut_hz": clamp(f, 20, 400) });
        else if (key === "low") set({ "eq.low_hz": clamp(f, 60, 500), "eq.low_db": g });
        else if (key === "mid") set({ "eq.mid_hz": clamp(f, 300, 6000), "eq.mid_db": g });
        else set({ "eq.high_hz": clamp(f, 2000, 16000), "eq.high_db": g });
      });
    const reset = () => {
      if (key === "lowcut") set({ "eq.lowcut_hz": 90 });
      else if (key === "low") set({ "eq.low_db": 0, "eq.low_hz": 180 });
      else if (key === "mid") set({ "eq.mid_db": 0, "eq.mid_hz": 2500, "eq.mid_q": 1 });
      else set({ "eq.high_db": 0, "eq.high_hz": 8000 });
    };
    const wheel = (e: React.WheelEvent) => {
      if (key !== "mid") return;
      e.preventDefault();
      set({ "eq.mid_q": clamp(v("eq.mid_q") * (e.deltaY < 0 ? 1.12 : 1 / 1.12), 0.3, 4) });
    };
    const text = key === "lowcut" ? fmtHz(cfg.f) : `${fmtHz(cfg.f)} ${cfg.db > 0 ? "+" : ""}${cfg.db.toFixed(1)} dB${key === "mid" ? ` Q${v("eq.mid_q").toFixed(1)}` : ""}`;
    return (
      <g key={key} className="fx-node" onPointerDown={drag} onDoubleClick={reset} onWheel={wheel}>
        <circle cx={x} cy={clamp(y, 6, h - 6)} r={13} fill="transparent" />
        <circle cx={x} cy={clamp(y, 6, h - 6)} r={6.5} fill={cfg.color} stroke="#0a0a0c" strokeWidth={2} />
        <text x={clamp(x, 30, w - 30)} y={clamp(y, 6, h - 6) - 12} textAnchor="middle" className="fx-node-label" fill={cfg.color}>
          {cfg.label}
        </text>
        <title>{text}</title>
      </g>
    );
  };

  return (
    <GraphFrame tip="eqGraph" hint="Drag the dots · scroll on Mid to change its width · double-click resets" off={!on}>
      <div ref={wrap} className="fx-graph-box" style={{ height: h }}>
        <canvas ref={canvas} className="fx-graph-canvas" />
        <svg ref={svg} width={w} height={h} className="fx-graph-svg">
          {[50, 100, 200, 500, 1000, 2000, 5000, 10000].map((f) => (
            <g key={f}>
              <line x1={fx(f)} x2={fx(f)} y1={0} y2={h} className="fx-grid" />
              <text x={fx(f) + 3} y={h - 4} className="fx-axis">
                {fmtHz(f)}
              </text>
            </g>
          ))}
          {[-12, -6, 6, 12].map((d) => (
            <g key={d}>
              <line x1={0} x2={w} y1={yDb(d)} y2={yDb(d)} className="fx-grid" />
              <text x={3} y={yDb(d) - 2} className="fx-axis">
                {d > 0 ? `+${d}` : d}
              </text>
            </g>
          ))}
          <line x1={0} x2={w} y1={yDb(0)} y2={yDb(0)} className="fx-grid zero" />
          <polyline points={bandPts.low.join(" ")} className="fx-band" stroke="#6fd88a" />
          <polyline points={bandPts.mid.join(" ")} className="fx-band" stroke="#ee9a35" />
          <polyline points={bandPts.high.join(" ")} className="fx-band" stroke="#ff7ab6" />
          <polygon points={area} className="fx-curve-fill" />
          <polyline points={line} className="fx-curve" />
          {on && (["lowcut", "low", "mid", "high"] as const).map(node)}
        </svg>
      </div>
    </GraphFrame>
  );
}

/* ------------------------------------------------------------------ Gate + Compressor */
const D_MIN = -80;

export function DynamicsGraph({ p, send }: { p: FxParams; send: Send }) {
  const [wrap, w] = useWidth<HTMLDivElement>();
  const svg = useRef<SVGSVGElement>(null);
  const dot = useRef<SVGCircleElement>(null);
  const { v, set, dragging } = useLocalParams(p, send);
  const h = 170;
  const size = Math.min(w, h);
  const ox = (w - size) / 2;
  const px = (db: number) => ox + ((db - D_MIN) / -D_MIN) * size;
  const py = (db: number) => h - ((clamp(db, D_MIN, 6) - D_MIN) / (6 - D_MIN)) * h;
  const dbX = (x: number) => D_MIN + ((x - ox) / size) * -D_MIN;
  const gateOn = Boolean(p["gate.on"]);
  const compOn = Boolean(p["comp.on"]);
  const gT = v("gate.threshold_db");
  const cT = v("comp.threshold_db");
  const ratio = v("comp.ratio");
  const makeup = v("comp.makeup_db");

  const transfer = (i: number) => {
    let o = i;
    if (gateOn && i < gT) o = gT + (i - gT) * 10;
    if (compOn) {
      if (i > cT) o = cT + (i - cT) / ratio;
      o += makeup;
    }
    return o;
  };
  const pts: string[] = [];
  for (let i = D_MIN; i <= 0; i += 0.5) pts.push(`${px(i).toFixed(1)},${py(transfer(i)).toFixed(1)}`);
  const transferRef = useRef(transfer);
  transferRef.current = transfer;
  const pxRef = useRef(px);
  pxRef.current = px;
  const pyRef = useRef(py);
  pyRef.current = py;

  // live input level riding the curve
  useEffect(() => {
    let raf = 0;
    let shown = -120;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (visuals.hidden || !dot.current) return;
      const fresh = performance.now() - meters.at < 400;
      const lvl = fresh ? meters.in_peak : -120;
      shown = Math.max(lvl, shown - 1.2);
      const i = clamp(shown, D_MIN, 0);
      dot.current.setAttribute("cx", String(pxRef.current(i)));
      dot.current.setAttribute("cy", String(pyRef.current(transferRef.current(i))));
      dot.current.style.opacity = shown > D_MIN ? "1" : "0";
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  const ratioX = px(0);
  const ratioY = py(transfer(0));
  return (
    <GraphFrame tip="dynGraph" hint="Teal dot = gate · orange dots = compressor threshold & ratio · white dot = your level" off={!gateOn && !compOn}>
      <div ref={wrap} className="fx-graph-box" style={{ height: h }}>
        <svg ref={svg} width={w} height={h} className="fx-graph-svg">
          {[-60, -40, -20].map((d) => (
            <g key={d}>
              <line x1={px(d)} x2={px(d)} y1={0} y2={h} className="fx-grid" />
              <line x1={ox} x2={ox + size} y1={py(d)} y2={py(d)} className="fx-grid" />
              <text x={px(d) + 2} y={h - 4} className="fx-axis">
                {d}
              </text>
            </g>
          ))}
          <text x={ox + size - 2} y={h - 4} className="fx-axis" textAnchor="end">
            in dB →
          </text>
          <line x1={px(D_MIN)} y1={py(D_MIN)} x2={px(0)} y2={py(0)} className="fx-grid zero" />
          <polyline points={pts.join(" ")} className="fx-curve" />
          {gateOn && (
            <g
              className="fx-node"
              onPointerDown={(e) => startDrag(e, svg.current, dragging, (x) => set({ "gate.threshold_db": clamp(Math.round(dbX(x)), -80, -20) }))}
              onDoubleClick={() => set({ "gate.threshold_db": -55 })}
            >
              <line x1={px(gT)} x2={px(gT)} y1={0} y2={h} stroke="#4fd1c5" strokeDasharray="3 3" />
              <circle cx={px(gT)} cy={h - 14} r={13} fill="transparent" />
              <circle cx={px(gT)} cy={h - 14} r={6} fill="#4fd1c5" stroke="#0a0a0c" strokeWidth={2} />
              <title>{`Gate threshold ${gT.toFixed(0)} dB`}</title>
            </g>
          )}
          {compOn && (
            <>
              <g
                className="fx-node"
                onPointerDown={(e) => startDrag(e, svg.current, dragging, (x) => set({ "comp.threshold_db": clamp(Math.round(dbX(x)), -50, 0) }))}
                onDoubleClick={() => set({ "comp.threshold_db": -20 })}
              >
                <circle cx={px(cT)} cy={py(transfer(cT))} r={13} fill="transparent" />
                <circle cx={px(cT)} cy={py(transfer(cT))} r={6.5} fill="#ee9a35" stroke="#0a0a0c" strokeWidth={2} />
                <title>{`Compressor threshold ${cT.toFixed(0)} dB`}</title>
              </g>
              <g
                className="fx-node"
                onPointerDown={(e) =>
                  startDrag(e, svg.current, dragging, (_x, y) => {
                    // the curve's end height sets the ratio: 1:1 (diagonal) .. 20:1 (flat)
                    const outAtTop = D_MIN + ((h - y) / h) * (6 - D_MIN) - makeup;
                    const span = 0 - cT;
                    const rise = clamp(outAtTop - cT, span / 20, span);
                    set({ "comp.ratio": clamp(Math.round((span / rise) * 10) / 10, 1, 20) });
                  })
                }
                onDoubleClick={() => set({ "comp.ratio": 3 })}
              >
                <circle cx={ratioX} cy={ratioY} r={13} fill="transparent" />
                <rect x={ratioX - 6} y={ratioY - 6} width={12} height={12} rx={2} fill="#ee9a35" stroke="#0a0a0c" strokeWidth={2} />
                <title>{`Ratio ${ratio.toFixed(1)}:1 (drag up/down)`}</title>
              </g>
            </>
          )}
          <circle ref={dot} r={4} fill="#fff" className="fx-live-dot" />
        </svg>
      </div>
    </GraphFrame>
  );
}

/* ------------------------------------------------------------------ Echo */
export function EchoGraph({ p, send }: { p: FxParams; send: Send }) {
  const [wrap, w] = useWidth<HTMLDivElement>();
  const svg = useRef<SVGSVGElement>(null);
  const { v, set, dragging } = useLocalParams(p, send);
  const h = 120;
  const T = 2000; // ms shown
  const tx = (ms: number) => 14 + (ms / T) * (w - 24);
  const xt = (x: number) => ((x - 14) / (w - 24)) * T;
  const ay = (a: number) => h - 16 - a * (h - 30);
  const time = v("echo.time_ms");
  const mix = v("echo.mix");
  const fb = v("echo.feedback");
  const on = Boolean(p["echo.on"]);
  const taps: { t: number; a: number }[] = [];
  for (let k = 1, a = mix; k <= 24 && k * time <= T && a > 0.005; k++, a *= fb) taps.push({ t: k * time, a });
  const second = taps[1];
  return (
    <GraphFrame tip="echoGraph" hint="Drag the first repeat: left/right = time, up/down = amount · drag the second = how many repeats" off={!on}>
      <div ref={wrap} className="fx-graph-box" style={{ height: h }}>
        <svg ref={svg} width={w} height={h} className="fx-graph-svg">
          {[0, 250, 500, 1000, 1500, 2000].map((ms) => (
            <g key={ms}>
              <line x1={tx(ms)} x2={tx(ms)} y1={0} y2={h - 14} className="fx-grid" />
              <text x={tx(ms) + 2} y={h - 3} className="fx-axis">
                {ms ? `${ms / 1000}s` : "you"}
              </text>
            </g>
          ))}
          <rect x={tx(0) - 3} y={ay(1)} width={6} height={h - 16 - ay(1)} rx={2} fill="#a4a4ae" />
          {taps.map((tp, i) => (
            <rect key={i} x={tx(tp.t) - 3} y={ay(tp.a)} width={6} height={h - 16 - ay(tp.a)} rx={2} fill="#ee9a35" opacity={1 - i * 0.025} />
          ))}
          {on && (
            <g
              className="fx-node"
              onPointerDown={(e) =>
                startDrag(e, svg.current, dragging, (x, y) =>
                  set({ "echo.time_ms": clamp(Math.round(xt(x)), 30, 1500), "echo.mix": clamp(Math.round(((h - 16 - y) / (h - 30)) * 100) / 100, 0, 1) }),
                )
              }
              onDoubleClick={() => set({ "echo.time_ms": 250 })}
            >
              <circle cx={tx(time)} cy={ay(mix)} r={13} fill="transparent" />
              <circle cx={tx(time)} cy={ay(mix)} r={6.5} fill="#ee9a35" stroke="#0a0a0c" strokeWidth={2} />
              <text x={clamp(tx(time), 30, w - 40)} y={ay(mix) - 11} textAnchor="middle" className="fx-node-label" fill="#ee9a35">
                {Math.round(time)} ms
              </text>
            </g>
          )}
          {on && second && (
            <g
              className="fx-node"
              onPointerDown={(e) => startDrag(e, svg.current, dragging, (_x, y) => set({ "echo.feedback": clamp(((h - 16 - y) / (h - 30)) / Math.max(0.01, mix), 0, 0.9) }))}
              onDoubleClick={() => set({ "echo.feedback": 0.3 })}
            >
              <circle cx={tx(second.t)} cy={ay(second.a)} r={12} fill="transparent" />
              <rect x={tx(second.t) - 5.5} y={ay(second.a) - 5.5} width={11} height={11} rx={2} fill="#ee9a35" stroke="#0a0a0c" strokeWidth={2} />
              <title>{`Repeats ${Math.round(fb * 100)}%`}</title>
            </g>
          )}
          {on && !taps[0] && (
            <text x={w / 2} y={22} textAnchor="middle" className="fx-axis">
              Drag the dot up to hear repeats
            </text>
          )}
        </svg>
      </div>
    </GraphFrame>
  );
}

/* ------------------------------------------------------------------ Reverb */
/** Rough decay time of the Freeverb room for a size (only for the picture). */
const decaySeconds = (size: number) => 0.3 + 5.5 * size * size;

export function ReverbGraph({ p, send }: { p: FxParams; send: Send }) {
  const [wrap, w] = useWidth<HTMLDivElement>();
  const svg = useRef<SVGSVGElement>(null);
  const { v, set, dragging } = useLocalParams(p, send);
  const h = 120;
  const T = 6.5;
  const tx = (s: number) => 14 + (s / T) * (w - 24);
  const ay = (a: number) => h - 16 - a * (h - 30);
  const size = v("reverb.size");
  const mix = v("reverb.mix");
  const damp = v("reverb.damping");
  const on = Boolean(p["reverb.on"]);
  const rt = decaySeconds(size);
  const N = 90;
  const top: string[] = [];
  for (let i = 0; i <= N; i++) {
    const t = (i / N) * T;
    const env = mix * Math.pow(10, (-3 * t) / rt); // -60 dB at rt
    top.push(`${tx(t).toFixed(1)},${ay(env).toFixed(1)}`);
  }
  const fill = `${tx(0)},${h - 16} ${top.join(" ")} ${tx(T)},${h - 16}`;
  const hx = tx(rt * 0.35);
  const hy = ay(mix * Math.pow(10, -1.05));
  const shade = Math.round(140 + (1 - damp) * 100);
  return (
    <GraphFrame tip="reverbGraph" hint="Drag the dot: left/right = room size (tail length), up/down = amount" off={!on}>
      <div ref={wrap} className="fx-graph-box" style={{ height: h }}>
        <svg ref={svg} width={w} height={h} className="fx-graph-svg">
          {[0, 1, 2, 3, 4, 5, 6].map((s) => (
            <g key={s}>
              <line x1={tx(s)} x2={tx(s)} y1={0} y2={h - 14} className="fx-grid" />
              <text x={tx(s) + 2} y={h - 3} className="fx-axis">
                {s}s
              </text>
            </g>
          ))}
          <polygon points={fill} fill={`rgba(${shade}, ${Math.round(shade * 0.62)}, 255, 0.22)`} />
          <polyline points={top.join(" ")} className="fx-curve" />
          <text x={w - 8} y={14} textAnchor="end" className="fx-axis">
            tail ≈ {rt.toFixed(1)} s
          </text>
          {on && (
            <g
              className="fx-node"
              onPointerDown={(e) =>
                startDrag(e, svg.current, dragging, (x, y) => {
                  const t = clamp(((x - 14) / (w - 24)) * T, 0.1, T) / 0.35;
                  const sz = clamp(Math.sqrt(Math.max(0, t - 0.3) / 5.5), 0, 1);
                  const a = clamp(((h - 16 - y) / (h - 30)) / Math.pow(10, -1.05), 0, 1);
                  set({ "reverb.size": Math.round(sz * 100) / 100, "reverb.mix": Math.round(a * 100) / 100 });
                })
              }
              onDoubleClick={() => set({ "reverb.size": 0.5, "reverb.mix": 0.25 })}
            >
              <circle cx={hx} cy={hy} r={13} fill="transparent" />
              <circle cx={hx} cy={hy} r={6.5} fill="#9a5cff" stroke="#0a0a0c" strokeWidth={2} />
              <title>{`Size ${Math.round(size * 100)}% · Amount ${Math.round(mix * 100)}%`}</title>
            </g>
          )}
        </svg>
      </div>
    </GraphFrame>
  );
}
