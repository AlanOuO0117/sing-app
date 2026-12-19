import { useEffect, useRef } from "react";
import { mic } from "../lib/feeds";
import type { BackendState } from "../lib/types";
import { NoisePanel } from "./NoisePanel";

export function StatusBar({ state, connected }: { state: BackendState | null; connected: boolean }) {
  const fps = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const id = setInterval(() => {
      if (fps.current) fps.current.textContent = `${mic.fps.toFixed(0)} fps`;
    }, 500);
    return () => clearInterval(id);
  }, []);
  const a = state?.audio;
  const input = a?.input;
  return (
    <div className="statusbar">
      <NoisePanel state={state} />
      <div className="status-info">
        <span className={`dot ${connected ? "ok" : "bad"}`} title={connected ? "Backend connected" : "Backend offline"} />
        {a && (
          <span className="mono" title={input?.fallback_reason ?? undefined}>
            {input
              ? `${input.mode === "ASIO" ? "ASIO" : `${a.hostapi.replace("Windows ", "")} ${input.mode === "exclusive" ? "Exclusive" : "Shared"}`} · ${(a.samplerate / 1000).toFixed(1)} kHz · ${a.blocksize} smp · in ${input.latency_ms.toFixed(1)} ms`
              : a.input_error ?? "Mic closed"}
            {a.output ? ` · out ${a.output.latency_ms.toFixed(1)} ms` : ""}
          </span>
        )}
        <span ref={fps} className="mono dim" />
      </div>
    </div>
  );
}
