import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../lib/api";
import { PeakMeter, fmtLevel, meterFrac } from "../../lib/meter";
import { meters, store } from "../../lib/store";
import type { BackendState, DeviceList, FxState, MacroName } from "../../lib/types";
import { VolumeSlider } from "../MicCheck";
import { DynamicsGraph, EchoGraph, EqGraph, ReverbGraph } from "./Graphs";
import { Knob, fmt } from "./Knob";
import { Tip, TipsOn } from "./Tip";

const fail = (e: unknown) => store.toast("error", (e as Error).message);

/* ------------------------------------------------------------------ batched sending */
type Patch = { params?: Record<string, number | boolean>; macros?: Partial<Record<MacroName, number>>; [k: string]: unknown };

/** Knob drags fire constantly: merge changes and send at most every 40 ms. */
function useFxSender() {
  const pending = useRef<Patch | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const flush = useCallback(() => {
    timer.current = undefined;
    const body = pending.current;
    pending.current = null;
    if (body) api.fx(body).catch(fail);
  }, []);
  return useCallback(
    (patch: Patch) => {
      const p = (pending.current ??= {});
      for (const [k, v] of Object.entries(patch)) {
        if ((k === "params" || k === "macros") && v && typeof v === "object") {
          p[k] = { ...(p[k] as object), ...(v as object) } as never;
        } else p[k] = v;
      }
      if (timer.current === undefined) timer.current = window.setTimeout(flush, 40);
    },
    [flush],
  );
}

/* ------------------------------------------------------------------ small parts */
function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => void; label?: string; disabled?: boolean }) {
  return (
    <button className={`toggle ${on ? "on" : ""}`} disabled={disabled} onClick={() => onChange(!on)}>
      <span className="knob" />
      {label}
    </button>
  );
}

/** Show a level as text; only touches the DOM when the shown text changes. */
function setDb(el: HTMLSpanElement | null, db: number): void {
  const text = fmtLevel(db);
  if (el && el.textContent !== text) el.textContent = text;
}

/* The quiet hint looks at the loudest mic peak of the last 8 s (1 s buckets). */
const QUIET_DB = -20; // singing that never peaks above this needs more Scarlett gain (backend mictest.py)
const NOISE_DB = -50; // ...but anything under this is just the room

/** Input / output level bars with "too loud" / "too quiet" hints, animated outside React. */
function Meters() {
  const inBar = useRef<HTMLDivElement>(null);
  const inHold = useRef<HTMLDivElement>(null);
  const outBar = useRef<HTMLDivElement>(null);
  const inVal = useRef<HTMLSpanElement>(null);
  const outVal = useRef<HTMLSpanElement>(null);
  const [clip, setClip] = useState(false);
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    let raf = 0;
    const mIn = new PeakMeter();
    const mOut = new PeakMeter();
    let lastClip = false;
    let lastQuiet = false;
    const recent = new Array<number>(8).fill(-120);
    let sec = 0;
    const pct = (db: number) => meterFrac(db) * 100;
    const loop = () => {
      const fresh = performance.now() - meters.at < 400;
      mIn.update(fresh ? meters.in_peak : -120);
      mOut.update(fresh ? meters.out_peak : -120);
      if (inBar.current) inBar.current.style.clipPath = `inset(0 ${100 - pct(mIn.shown)}% 0 0)`;
      if (inHold.current) inHold.current.style.left = `${pct(mIn.hold)}%`;
      if (outBar.current) outBar.current.style.clipPath = `inset(0 ${100 - pct(mOut.shown)}% 0 0)`;
      setDb(inVal.current, mIn.hold);
      setDb(outVal.current, mOut.shown);
      const c = fresh && meters.clip;
      if (c !== lastClip) {
        lastClip = c;
        setClip(c);
      }
      const s = Math.floor(performance.now() / 1000);
      if (s !== sec) {
        sec = s;
        recent[s % 8] = -120;
      }
      if (fresh) recent[s % 8] = Math.max(recent[s % 8], meters.in_peak);
      const loudest = Math.max(...recent);
      const q = loudest > NOISE_DB && loudest < QUIET_DB;
      if (q !== lastQuiet) {
        lastQuiet = q;
        setQuiet(q);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className="fx-meters">
      <Tip id="meterIn" className="fx-meter-row">
        <span className="fx-meter-lbl">In</span>
        <div className="fx-meter">
          <div ref={inBar} className="fx-meter-fill" />
          <div ref={inHold} className="fx-meter-hold" />
        </div>
        <span ref={inVal} className="fx-meter-val" />
      </Tip>
      <Tip id="meterOut" className="fx-meter-row">
        <span className="fx-meter-lbl">Out</span>
        <div className="fx-meter">
          <div ref={outBar} className="fx-meter-fill" />
        </div>
        <span ref={outVal} className="fx-meter-val" />
      </Tip>
      {clip && <div className="fx-clip">Too loud — turn the Scarlett gain knob down</div>}
      {quiet && !clip && <div className="fx-hint">Your mic sounds quiet. Turn the Scarlett gain knob up, or run Settings → Mic test for a volume.</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ preset bar */
function PresetBar({ fx, pro }: { fx: FxState; pro: boolean }) {
  const [saving, setSaving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [name, setName] = useState("");
  const current = fx.presets.find((p) => p.name === fx.preset);
  const isUser = current && !current.builtin;

  const doSave = () => {
    const n = name.trim();
    if (!n) return;
    api
      .fxPreset("save", n)
      .then(() => {
        setSaving(false);
        store.toast("info", `Saved preset “${n}”`);
      })
      .catch(fail);
  };
  const doRename = () => {
    const n = name.trim();
    if (!n || !fx.preset) return;
    api.fxPreset("rename", fx.preset, n).then(() => setRenaming(false)).catch(fail);
  };

  if (saving || renaming) {
    return (
      <div className="fx-preset">
        <input
          autoFocus
          className="fx-name"
          placeholder={saving ? "Name for this sound" : "New name"}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") (saving ? doSave : doRename)();
            if (e.key === "Escape") {
              setSaving(false);
              setRenaming(false);
            }
          }}
        />
        <button className="btn primary small" onClick={saving ? doSave : doRename}>
          {saving ? "Save" : "Rename"}
        </button>
        <button className="btn ghost small" onClick={() => (setSaving(false), setRenaming(false))}>
          Cancel
        </button>
      </div>
    );
  }
  if (confirmDelete && fx.preset) {
    return (
      <div className="fx-preset">
        <span className="fx-confirm">Delete “{fx.preset}”?</span>
        <button className="btn small danger" onClick={() => api.fxPreset("delete", fx.preset!).then(() => setConfirmDelete(false)).catch(fail)}>
          Delete
        </button>
        <button className="btn ghost small" onClick={() => setConfirmDelete(false)}>
          Keep
        </button>
      </div>
    );
  }
  const builtins = fx.presets.filter((p) => p.builtin);
  const mine = fx.presets.filter((p) => !p.builtin);
  return (
    <div className="fx-preset">
      <Tip id="preset">
        <select className="fx-select" value={fx.preset ?? ""} onChange={(e) => e.target.value && api.fxPreset("load", e.target.value).catch(fail)}>
          {!fx.preset && <option value="">Custom</option>}
          <optgroup label="Built-in">
            {builtins.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
                {p.name === fx.preset && fx.modified ? " (edited)" : ""}
              </option>
            ))}
          </optgroup>
          {mine.length > 0 && (
            <optgroup label="My presets">
              {mine.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                  {p.name === fx.preset && fx.modified ? " (edited)" : ""}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </Tip>
      <Tip id="savePreset">
        <button
          className="btn ghost small"
          onClick={() => {
            setName(isUser && fx.preset ? fx.preset : "");
            setSaving(true);
          }}
        >
          Save
        </button>
      </Tip>
      {isUser && pro && (
        <>
          <button className="btn ghost small" title="Rename this preset" onClick={() => (setName(fx.preset ?? ""), setRenaming(true))}>
            Rename
          </button>
          <button className="btn ghost small" title="Delete this preset" onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
        </>
      )}
      {pro && (
        <Tip id="ab">
          <span className="fx-ab">
            <button className={`seg-btn ${fx.ab_active === "A" ? "on" : ""}`} onClick={() => fx.ab_active !== "A" && api.fxAb("switch").catch(fail)}>
              A
            </button>
            <button className={`seg-btn ${fx.ab_active === "B" ? "on" : ""}`} onClick={() => fx.ab_active !== "B" && api.fxAb("switch").catch(fail)}>
              B
            </button>
            <button className="seg-btn" onClick={() => api.fxAb("copy").then(() => store.toast("info", `Copied ${fx.ab_active} to ${fx.ab_active === "A" ? "B" : "A"}`)).catch(fail)}>
              Copy
            </button>
          </span>
        </Tip>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Pro: one effect card */
function Card({ id, title, fx, send, graph, children }: { id: string; title: string; fx: FxState; send: (p: Patch) => void; graph?: ReactNode; children: ReactNode }) {
  const on = Boolean(fx.params[`${id}.on`]);
  return (
    <div className={`fx-card ${on ? "" : "bypassed"}`}>
      <div className="fx-card-head">
        <Tip id={`${id}.on`}>
          <Switch on={on} label={title} onChange={(v) => send({ params: { [`${id}.on`]: v } })} />
        </Tip>
      </div>
      {graph}
      <div className="fx-knobs">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------------ the panel */
export function VocalFxPanel({
  state,
  view,
  onView,
  tips,
  onTips,
}: {
  state: BackendState | null;
  view: "simple" | "pro";
  onView: (v: "simple" | "pro") => void;
  tips: boolean;
  onTips: (v: boolean) => void;
}) {
  const send = useFxSender();
  const [devices, setDevices] = useState<DeviceList | null>(null);
  const taps = useRef<number[]>([]);
  const pro = view === "pro";

  useEffect(() => {
    if (pro && !devices) api.devices().then(setDevices).catch(() => {});
  }, [pro, devices]);

  const fx = state?.fx;
  if (!state || !fx) return <div className="fx-panel fx-empty">Connecting to the audio engine…</div>;
  const p = fx.params;
  const spec = fx.spec;
  const num = (k: string) => Number(p[k]);

  /** A Pro knob bound to one parameter. */
  const K = (key: string, label: string, format: (v: number) => string, opts: { log?: boolean; bipolar?: boolean; step?: number; disabled?: boolean } = {}) => (
    <Tip id={key} key={key}>
      <Knob
        label={label}
        value={num(key)}
        min={spec[key].min}
        max={spec[key].max}
        def={spec[key].default}
        format={format}
        onChange={(v) => send({ params: { [key]: v } })}
        {...opts}
      />
    </Tip>
  );

  const tap = () => {
    const now = performance.now();
    const t = taps.current.filter((x) => now - x < 2000);
    t.push(now);
    taps.current = t.slice(-5);
    if (taps.current.length >= 2) {
      const iv = taps.current.slice(1).map((x, i) => x - taps.current[i]);
      const ms = iv.reduce((a, b) => a + b, 0) / iv.length;
      send({ params: { "echo.time_ms": Math.min(1500, Math.max(30, ms)) } });
    }
  };

  const out = state.audio.output;
  const cableName = fx.discord_stream?.device;
  const warnings: ReactNode[] = [];
  if (fx.error) warnings.push(fx.error);
  if (fx.cleanup_error && p["cleanup.on"]) warnings.push(`Noise Suppression unavailable: ${fx.cleanup_error}`);
  if (!state.audio.input) warnings.push(state.audio.input_error ?? "Microphone not connected — waiting for it…");
  if (!out) warnings.push(state.audio.output_error ?? "Headphone output is not open");
  if (fx.discord.send && !fx.discord_stream) warnings.push(fx.discord_error ?? "Discord send is starting…");

  return (
    <TipsOn.Provider value={tips}>
      <div className={`fx-panel ${fx.bypass ? "is-bypassed" : ""}`}>
        {/* ---------------- header */}
        <div className="fx-head">
          <Tip id="view">
            <div className="seg mini">
              <button className={!pro ? "on" : ""} onClick={() => onView("simple")}>
                Simple
              </button>
              <button className={pro ? "on" : ""} onClick={() => onView("pro")}>
                Pro
              </button>
            </div>
          </Tip>
          <PresetBar fx={fx} pro={pro} />
          <div className="fx-spacer" />
          <Tip id="tips">
            <button className={`chip-btn ${tips ? "on" : ""}`} onClick={() => onTips(!tips)} aria-label="Hover tips">
              ?
            </button>
          </Tip>
          <Tip id="bypass">
            <button className={`fx-bypass ${fx.bypass ? "" : "on"}`} onClick={() => send({ bypass: !fx.bypass })}>
              {fx.bypass ? "FX Bypassed" : "FX On"}
            </button>
          </Tip>
        </div>

        {warnings.length > 0 && (
          <div className="fx-warn">
            {warnings.map((w, i) => (
              <div key={i}>⚠ {w}</div>
            ))}
          </div>
        )}

        <Meters />

        {/* ---------------- Simple */}
        {!pro && (
          <div className="fx-simple">
            <Tip id="cleanup">
              <Knob
                label="Noise Suppression"
                value={p["cleanup.on"] ? num("cleanup.strength") : 0}
                min={0}
                max={1}
                def={0.8}
                format={fmt.pct}
                onChange={(v) => send({ params: { "cleanup.strength": v, "cleanup.on": v > 0.005 } })}
                size={64}
              />
            </Tip>
            <Tip id="reverb">
              <Knob label="Reverb" value={fx.macros.reverb} min={0} max={1} def={0.4} format={fmt.pct} onChange={(v) => send({ macros: { reverb: v } })} size={64} />
            </Tip>
            <Tip id="echo">
              <Knob label="Echo" value={fx.macros.echo} min={0} max={1} def={0} format={fmt.pct} onChange={(v) => send({ macros: { echo: v } })} size={64} />
            </Tip>
            <Tip id="chorus">
              <Knob label="Chorus" value={fx.macros.chorus} min={0} max={1} def={0} format={fmt.pct} onChange={(v) => send({ macros: { chorus: v } })} size={64} />
            </Tip>
            <Tip id="tone">
              <Knob label="Tone" value={fx.macros.tone} min={-1} max={1} def={0} bipolar format={fmt.tone} onChange={(v) => send({ macros: { tone: v } })} size={64} />
            </Tip>
            <Tip id="fxLevel">
              <Knob
                label="FX Level"
                value={num("out.fx_level")}
                min={0}
                max={1.5}
                def={1}
                format={fmt.pct}
                onChange={(v) => send({ params: { "out.fx_level": v } })}
                size={64}
              />
            </Tip>
          </div>
        )}

        {/* ---------------- Pro: the chain in signal order */}
        {pro && (
          <div className="fx-pro">
            <Card id="cleanup" title="Noise Suppression" fx={fx} send={send}>
              {K("cleanup.strength", "Strength", fmt.pct)}
            </Card>
            <Card id="gate" title="Gate" fx={fx} send={send}>
              {K("gate.threshold_db", "Threshold", fmt.db)}
              {K("gate.release_ms", "Release", fmt.ms, { log: true })}
            </Card>
            <Card id="eq" title="EQ" fx={fx} send={send} graph={<EqGraph p={p} send={send} sr={state.audio.samplerate} />}>
              {K("eq.lowcut_hz", "Low cut", fmt.hz, { log: true })}
              {K("eq.low_db", "Low", fmt.db, { bipolar: true })}
              {K("eq.low_hz", "Low freq", fmt.hz, { log: true })}
              {K("eq.mid_db", "Mid", fmt.db, { bipolar: true })}
              {K("eq.mid_hz", "Mid freq", fmt.hz, { log: true })}
              {K("eq.mid_q", "Mid Q", fmt.num, { log: true })}
              {K("eq.high_db", "High", fmt.db, { bipolar: true })}
              {K("eq.high_hz", "High freq", fmt.hz, { log: true })}
            </Card>
            <Card id="comp" title="Compressor" fx={fx} send={send} graph={<DynamicsGraph p={p} send={send} />}>
              {K("comp.threshold_db", "Threshold", fmt.db)}
              {K("comp.ratio", "Ratio", fmt.ratio, { log: true })}
              {K("comp.attack_ms", "Attack", fmt.ms, { log: true })}
              {K("comp.release_ms", "Release", fmt.ms, { log: true })}
              {K("comp.makeup_db", "Makeup", fmt.db)}
            </Card>
            <Card id="chorus" title="Chorus" fx={fx} send={send}>
              {K("chorus.mix", "Amount", fmt.pct)}
              {K("chorus.rate_hz", "Rate", fmt.rate, { log: true })}
              {K("chorus.depth", "Depth", fmt.pct)}
              {K("chorus.delay_ms", "Delay", fmt.ms, { log: true })}
            </Card>
            <Card id="echo" title="Echo" fx={fx} send={send} graph={<EchoGraph p={p} send={send} />}>
              {K("echo.mix", "Amount", fmt.pct)}
              {K("echo.time_ms", "Time", fmt.ms, { log: true })}
              {K("echo.feedback", "Repeats", fmt.pct)}
              <Tip id="tap">
                <button className="btn ghost small fx-tap" onClick={tap}>
                  Tap
                </button>
              </Tip>
            </Card>
            <Card id="reverb" title="Reverb" fx={fx} send={send} graph={<ReverbGraph p={p} send={send} />}>
              {K("reverb.mix", "Amount", fmt.pct)}
              {K("reverb.size", "Size", fmt.pct)}
              {K("reverb.damping", "Damping", fmt.pct)}
              {K("reverb.width", "Width", fmt.pct)}
            </Card>
            <Card id="limiter" title="Limiter" fx={fx} send={send}>
              {K("limiter.threshold_db", "Ceiling", fmt.db)}
              {K("limiter.release_ms", "Release", fmt.ms, { log: true })}
            </Card>
            <div className="fx-card">
              <div className="fx-card-head">
                <span className="fx-card-title">Output</span>
              </div>
              <div className="fx-knobs">
                {K("out.fx_level", "FX Level", fmt.pct)}
                <Tip id="monitorLevel">
                  <Knob label="Headphones" value={fx.monitor_level} min={0} max={1.5} def={1} format={fmt.pct} onChange={(v) => send({ monitor_level: v })} />
                </Tip>
              </div>
            </div>
          </div>
        )}

        {/* ---------------- routing, Discord, recording */}
        <div className="fx-foot">
          <div className="fx-row">
            <span className="fx-row-lbl">Listening</span>
            <div className="seg mini">
              <Tip id="modeDirect">
                <button className={fx.monitor_mode === "direct" ? "on" : ""} onClick={() => send({ monitor_mode: "direct" })}>
                  Direct Monitor + effects
                </button>
              </Tip>
              <Tip id="modeApp">
                <button className={fx.monitor_mode === "app" ? "on" : ""} onClick={() => send({ monitor_mode: "app" })}>
                  Everything through app
                </button>
              </Tip>
            </div>
          </div>
          {fx.monitor_ms != null && (
            <Tip id="delay">
              <div className={`fx-delay ${fx.monitor_ms > 35 ? "slow" : ""}`}>
                Effects reach your headphones in <b>{Math.round(fx.monitor_ms)} ms</b>
                {state.audio.driver === "ASIO" ? " · ASIO driver" : " · Windows audio"}
                {out ? ` · ${out.device}` : ""}
              </div>
            </Tip>
          )}
          {state.audio.asio_error && <div className="fx-hint">⚠ {state.audio.asio_error}</div>}
          {fx.monitor_mode === "direct" && <div className="fx-hint">Keep the Direct Monitor button on your Scarlett turned on: that's your dry voice, with zero delay.</div>}
          {fx.monitor_mode === "app" && <div className="fx-hint">Turn the Scarlett's Direct Monitor off, or you'll hear your voice twice.</div>}
          <VolumeSlider fx={fx} />
          <div className="fx-row">
            <Tip id="discordSend">
              <Switch on={fx.discord.send} label="Send to Discord" onChange={(v) => send({ discord: { send: v } })} />
            </Tip>
            <Tip id="discordSong">
              <Switch on={fx.discord.send_song} label="Send song too" onChange={(v) => send({ discord: { send_song: v } })} />
            </Tip>
            <Tip id="discordSetup">
              <span className="fx-link">Discord setup ⓘ</span>
            </Tip>
            <span className="fx-dim">{fx.discord.send && cableName ? `→ ${cableName}` : ""}</span>
          </div>
          {pro && (
            <>
              <div className="fx-row">
                <Tip id="discordDevice">
                  <select
                    className="fx-select"
                    value={fx.discord.device ?? ""}
                    onChange={(e) => send({ discord: { device: e.target.value || null } })}
                  >
                    <option value="">Auto (VB-Audio Virtual Cable)</option>
                    {devices?.outputs.map((d) => (
                      <option key={d.index} value={d.name}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </Tip>
              </div>
              <div className="fx-row">
                <span className="fx-row-lbl">Recording</span>
                <Tip id="recordFx">
                  <Switch on={fx.record_fx} label="Save with effects" onChange={(v) => send({ record_fx: v })} />
                </Tip>
                <Tip id="recordMix">
                  <Switch on={fx.record_mix} label="Save full mix with song" onChange={(v) => send({ record_mix: v })} />
                </Tip>
              </div>
              <div className="fx-dim fx-stats">
                Discord/recording path +{fx.latency_ms.toFixed(0)} ms (Noise Suppression) · mic {state.audio.input?.mode ?? "—"}
                {state.audio.input ? ` ${state.audio.input.latency_ms.toFixed(0)} ms` : ""} · gaps: headphones {fx.monitor_underruns}, Discord {fx.discord_underruns}
              </div>
            </>
          )}
        </div>
      </div>
    </TipsOn.Provider>
  );
}
