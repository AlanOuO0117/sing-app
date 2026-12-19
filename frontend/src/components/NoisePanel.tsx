import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { mic as live } from "../lib/feeds";
import { store } from "../lib/store";
import type { BackendState } from "../lib/types";

function Toggle({ on, onChange, label, disabled, title }: { on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; title?: string }) {
  return (
    <button className={`toggle ${on ? "on" : ""}`} disabled={disabled} title={title} onClick={() => onChange(!on)}>
      <span className="knob" />
      {label}
    </button>
  );
}

/** Input level meter + gate LED, animated outside React. */
function Meter() {
  const bar = useRef<HTMLDivElement>(null);
  const led = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let raf = 0;
    let shown = -90;
    const loop = () => {
      const fresh = performance.now() - live.arrival < 300;
      const db = fresh ? live.rmsDb : -120;
      shown = Math.max(db, shown - 1.2);
      const pct = Math.min(100, Math.max(0, ((shown + 70) / 70) * 100));
      if (bar.current) bar.current.style.width = `${pct}%`;
      if (led.current) led.current.classList.toggle("open", fresh && live.gate);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className="meter-wrap" title="Level after noise processing · LED = voice gate open">
      <span ref={led} className="led" />
      <div className="meter">
        <div ref={bar} className="meter-fill" />
      </div>
    </div>
  );
}

export function NoisePanel({ state }: { state: BackendState | null }) {
  const n = state?.settings.noise;
  const [strength, setStrength] = useState(n?.strength ?? 0.5);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (n) setStrength(n.strength);
  }, [n?.strength]);

  if (!n || !state) return <div className="noise" />;
  const set = (patch: Record<string, unknown>) => api.noise(patch).catch((e) => store.toast("error", e.message));
  return (
    <div className="noise" title="Noise processing applies to the microphone">
      <span className="lbl">Noise</span>
      <Toggle on={n.enabled} label="Suppress" onChange={(v) => set({ enabled: v })} title="Spectral noise suppressor + voice gate" />
      <input
        className="range strength"
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={strength}
        disabled={!n.enabled}
        style={{ ["--p" as string]: `${strength * 100}%` }}
        onChange={(e) => {
          const v = Number(e.target.value);
          setStrength(v);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => set({ strength: v }), 60);
        }}
      />
      <span className="mono pct">{Math.round(strength * 100)}%</span>
      <Toggle on={n.highpass} label={`HPF ${Math.round(n.highpass_hz)} Hz`} onChange={(v) => set({ highpass: v })} title="High-pass filter removes room rumble" />
      <Toggle
        on={n.rnnoise && state.rnnoise.available}
        label="RNNoise"
        disabled={!state.rnnoise.available}
        title={state.rnnoise.available ? "Neural noise suppression stage (+10 ms)" : state.rnnoise.error ?? "unavailable"}
        onChange={(v) => set({ rnnoise: v })}
      />
      <button className="btn ghost small" disabled={state.calibrating} onClick={() => api.calibrate()} title="Stay quiet for 1.5 s to learn the room noise">
        {state.calibrating ? "Listening…" : "Learn room"}
      </button>
      <Meter />
    </div>
  );
}
