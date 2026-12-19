import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { PeakMeter, meterFrac } from "../lib/meter";
import { meters, store } from "../lib/store";
import type { BackendState, FxState, MicTestResult } from "../lib/types";
import { Tip } from "./fx/Tip";

const fail = (e: unknown) => store.toast("error", (e as Error).message);
const pct = (v: number) => `${Math.round(v * 100)}%`;
const toDb = (v: number) => 20 * Math.log10(Math.max(v, 1e-6));

/* ------------------------------------------------------------------ output volume */
/** Slider position (0..1) <-> volume: the left half is 0..100%, the right half
 * climbs evenly in dB from 100% to the maximum, so 100% sits in the middle. */
const toVolume = (p: number, max: number) => (p <= 0.5 ? p * 2 : 10 ** ((p - 0.5) * 2 * Math.log10(max)));
const toPos = (v: number, max: number) => (v <= 1 ? v / 2 : 0.5 + Math.log10(v) / (2 * Math.log10(max)));

/** Your voice's volume in Discord and recordings, 0..1000%. Sends at most every 40 ms. */
export function VolumeSlider({ fx }: { fx: FxState }) {
  const [drag, setDrag] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(fx.volume);
  const v = drag ?? fx.volume;
  const set = (vol: number) => {
    const snapped = Math.abs(vol - 1) < 0.04 ? 1 : Math.round(vol * 100) / 100;
    latest.current = snapped;
    setDrag(snapped);
    if (timer.current === undefined)
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        api.fx({ volume: latest.current }).catch(fail);
      }, 40);
  };
  useEffect(() => {
    if (drag !== null && timer.current === undefined && Math.abs(fx.volume - drag) < 0.005) setDrag(null);
  }, [fx.volume, drag]);
  const p = toPos(v, fx.volume_max);
  return (
    <Tip id="volume" className="vol-row">
      <span className="vol-ico" aria-hidden>
        🔈
      </span>
      <input
        type="range"
        className="range vol-slider"
        min={0}
        max={1}
        step={0.001}
        value={p}
        style={{ ["--p" as string]: `${p * 100}%` }}
        onChange={(e) => set(toVolume(Number(e.target.value), fx.volume_max))}
        onDoubleClick={() => set(1)}
        aria-label="Output volume"
      />
      <span className="vol-ico" aria-hidden>
        🔊
      </span>
      <span className={`vol-val ${v > 4 ? "hot" : ""}`}>{pct(v)}</span>
    </Tip>
  );
}

/* ------------------------------------------------------------------ live level */
/** Discord-style segmented input meter, animated outside React. */
function SegMeter() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const m = new PeakMeter();
    let raf = 0;
    const loop = () => {
      m.update(performance.now() - meters.at < 400 ? meters.in_peak : -120);
      const lit = Math.round(meterFrac(m.shown) * 12);
      ref.current?.querySelectorAll("i").forEach((el, i) => el.classList.toggle("on", i < lit));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div ref={ref} className="seg-meter" aria-hidden>
      {Array.from({ length: 12 }, (_, i) => (
        <i key={i} className={i >= 11 ? "red" : i >= 9 ? "yellow" : ""} />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ the take */
/** The recorded take as Discord hears it, moved up or down by the current volume. */
function TakeGraph({ r, volume }: { r: MicTestResult; volume: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    const g = c?.getContext("2d");
    if (!c || !g) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    c.width = w * dpr;
    c.height = h * dpr;
    g.scale(dpr, dpr);
    const y = (db: number) => h - meterFrac(db) * h;
    // the good zone for loud singing: peaks between -18 and -3 dB
    g.fillStyle = "rgba(111, 216, 138, 0.1)";
    g.fillRect(0, y(-3), w, y(-18) - y(-3));
    g.fillStyle = "#6b6b76";
    g.font = "9px sans-serif";
    g.fillText("good zone", 4, y(-3) + 10);
    const shift = r.volume > 0.05 ? toDb(volume / r.volume) : 0;
    const n = r.envelope_db.length;
    const bw = w / n;
    r.envelope_db.forEach((db, i) => {
      const d = Math.min(0, db + shift);
      g.fillStyle = d >= -1 ? "#ff6464" : d >= -18 ? "#6fd88a" : "#a4a4ae";
      g.fillRect(i * bw, y(d), Math.max(1, bw - 1), h - y(d));
    });
  }, [r, volume]);
  return <canvas ref={ref} className="take-graph" />;
}

const CABLE_LOSS_DB = 1.5; // backend mictest.py

const VERDICT: Record<MicTestResult["verdict"], (r: MicTestResult) => string> = {
  silent: () => "We didn't hear you. Check the mic cable, and the Mic input setting under Audio engine, then test again.",
  clip: () => "Too loud: your voice hit the top and will crackle. Turn the GAIN knob on the Scarlett down a little, then test again.",
  quiet: (r) =>
    `Your mic arrives very quietly (loudest moment ${Math.round(r.mic_peak_db)} dB). Best fix: turn the GAIN knob on the Scarlett up until loud singing lights its ring green, never red, then test again. Until then, the suggested volume makes up for it.`,
  good: () => "Your mic level is good.",
};

/* ------------------------------------------------------------------ the panel */
/** Mic test: record 5 s, see and hear it as Discord does, take the suggested volume. */
export function MicCheck({ state }: { state: BackendState }) {
  const fx = state.fx;
  const t = state.mictest;
  const r = t.result;
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (t.phase !== "recording") return;
    const end = performance.now() + t.seconds * 1000;
    const tick = () => setLeft(Math.max(0, Math.ceil((end - performance.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 200);
    return () => window.clearInterval(id);
  }, [t.phase, t.seconds]);

  const recording = t.phase === "recording";
  const playing = t.phase === "playing";
  const call = (action: "start" | "play" | "stop", which?: "fx" | "raw") => api.micTest(action, which).catch(fail);
  const rec = r?.recommended ?? null;
  const differs = rec !== null && Math.abs(rec - fx.volume) >= 0.05;

  return (
    <div className="mic-check">
      <div className="mic-row">
        <Tip id="micTest">
          <button className={`btn small mic-test-btn ${recording ? "on" : ""}`} disabled={!state.audio.input} onClick={() => call(recording ? "stop" : "start")}>
            {recording ? `● Recording… ${left}s` : r ? "◉ Test again" : "◉ Test mic"}
          </button>
        </Tip>
        <SegMeter />
      </div>
      {recording && <div className="info">Sing or talk the way you do on Discord, loud parts included.</div>}

      <div className="mic-label">Output volume (your voice in Discord and recordings)</div>
      <VolumeSlider fx={fx} />

      {r && !recording && (
        <div className="mic-result">
          <TakeGraph r={r} volume={fx.volume} />
          <div className="row-actions">
            <button className="btn small" onClick={() => call("play", "fx")}>
              ▶ Hear it as Discord does
            </button>
            <button className="btn ghost small" onClick={() => call("play", "raw")}>
              ▶ Plain mic
            </button>
            {playing && (
              <button className="btn ghost small" onClick={() => call("stop")}>
                ■ Stop
              </button>
            )}
          </div>
          <div className={`mic-verdict ${r.verdict}`}>{VERDICT[r.verdict](r)}</div>
          {rec !== null &&
            (differs ? (
              <div className="mic-apply">
                Suggested volume: <b>{pct(rec)}</b>
                <button className="btn primary small" onClick={() => api.fx({ volume: rec }).catch(fail)}>
                  Apply
                </button>
              </div>
            ) : (
              <div className="mic-apply">✓ Your volume is right for Discord ({pct(fx.volume)}).</div>
            ))}
          <div className="info">
            {r.source === "cable"
              ? "Measured where Discord listens (CABLE Output), Windows volume included."
              : "Measured inside Sing App: turn on Send to Discord to measure what Discord really gets."}
          </div>
          {r.cable_loss_db !== null && r.cable_loss_db > CABLE_LOSS_DB && (
            <div className="mic-verdict clip">
              Windows turns the Discord cable down by {Math.round(r.cable_loss_db)} dB, so Discord hears you quieter. Fix it once: Windows Sound settings → Playback → “CABLE Input” → Properties → Levels → 100. Then test again. (The suggested volume assumes it's fixed.)
            </div>
          )}
          {fx.bypass && <div className="info">Effects are bypassed, so the test is your plain voice. Turn FX On and test again to hear the effects.</div>}
        </div>
      )}
    </div>
  );
}
