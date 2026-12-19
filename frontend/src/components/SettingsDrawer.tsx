import { useEffect, useState, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { store } from "../lib/store";
import { MAX_SECONDS, MIN_SECONDS, setTimeline, timelineStore } from "../lib/timeline";
import type { BackendState, DeviceList, ShellSettings, UiPrefs } from "../lib/types";
import { Caret, Close } from "./Icons";
import { MicCheck } from "./MicCheck";
import { Tip } from "./fx/Tip";

interface Props {
  state: BackendState | null;
  prefs: UiPrefs;
  onPrefs: (p: Partial<UiPrefs>) => void;
  onClose: () => void;
}

const err = (e: unknown) => store.toast("error", (e as Error).message);

/** Number input that commits on blur / Enter instead of on every keystroke. */
function NumberField({ value, min, max, step, onCommit }: { value: number; min: number; max: number; step?: number; onCommit: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const v = Number(text);
    if (Number.isFinite(v) && v !== value) onCommit(Math.min(max, Math.max(min, v)));
    else setText(String(value));
  };
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && (e.currentTarget as HTMLInputElement).blur()}
    />
  );
}

/** Turn a key press into an Electron accelerator like "Control+Alt+F". */
function accelerator(e: React.KeyboardEvent): string | null {
  const k = e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(k)) return null;
  const mods = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super"].filter(Boolean) as string[];
  if (!mods.length || (mods.length === 1 && mods[0] === "Shift")) return null; // needs Ctrl / Alt / Win
  let key = k.length === 1 ? k.toUpperCase() : k;
  if (key === " ") key = "Space";
  if (/^Arrow/.test(key)) key = key.slice(5);
  return [...mods, key].join("+");
}

/** The time window shared by the pitch, waveform and spectrogram panels. */
function TimelineSettings() {
  const tl = useSyncExternalStore(timelineStore.subscribe, timelineStore.get);
  return (
    <div className="row2">
      <Tip id="timeSpan">
        <label>
          Time span · {tl.seconds.toFixed(1)}s
          <input type="range" className="range" min={MIN_SECONDS} max={MAX_SECONDS} step={0.5} value={tl.seconds} onChange={(e) => setTimeline({ seconds: Number(e.target.value) })} />
        </label>
      </Tip>
    </div>
  );
}

function AppSection() {
  const bridge = window.singapp;
  const [shell, setShell] = useState<ShellSettings | null>(null);
  const [capturing, setCapturing] = useState(false);
  useEffect(() => {
    if (!bridge) return;
    bridge.getShell().then(setShell);
    return bridge.onShellSettings(setShell);
  }, [bridge]);
  if (!bridge || !shell) return null;
  const pretty = (a: string) => a.replace("Control", "Ctrl").replace("Super", "Win");
  return (
    <section>
      <h4>App</h4>
      <label className="check">
        <input type="checkbox" checked={shell.startWithWindows} onChange={(e) => bridge.setShell({ startWithWindows: e.target.checked }).then(setShell)} />
        Start with Windows (hidden in the tray, effects and Discord send running)
      </label>
      <label>
        FX On / Bypass shortcut (works everywhere, even in games)
        <input
          readOnly
          className={capturing ? "capturing" : ""}
          value={capturing ? "Press the new shortcut… (Esc to cancel)" : shell.hotkey ? pretty(shell.hotkey) : "None"}
          onFocus={() => setCapturing(true)}
          onBlur={() => setCapturing(false)}
          onKeyDown={(e) => {
            e.preventDefault();
            if (e.key === "Escape") return (e.currentTarget as HTMLInputElement).blur();
            if (e.key === "Backspace" || e.key === "Delete") {
              bridge.setShell({ hotkey: "" }).then(setShell);
              return (e.currentTarget as HTMLInputElement).blur();
            }
            const acc = accelerator(e);
            if (!acc) return;
            bridge.setShell({ hotkey: acc }).then(setShell);
            (e.currentTarget as HTMLInputElement).blur();
          }}
        />
      </label>
      {shell.hotkeyError && <div className="info warn">{shell.hotkeyError} — pick another one.</div>}
      <div className="info">
        Closing the window (✕) hides Sing App in the tray. Quit from the tray icon or the ☰ menu.
        {shell.restarts > 0 && ` Audio engine restarted ${shell.restarts}× after a crash.`}
      </div>
    </section>
  );
}

/** A device list that applies on change (like Discord): picking one restarts the audio. */
function DeviceSelect({ label, value, list, onPick }: { label: string; value: string | null; list?: DeviceList["inputs"]; onPick: (name: string | null) => void }) {
  return (
    <label>
      {label}
      <select value={value ?? ""} onChange={(e) => onPick(e.target.value || null)}>
        <option value="">System default</option>
        {list?.map((d) => (
          <option key={d.index} value={d.name}>
            {d.name}
            {d.default ? " (default)" : ""}
          </option>
        ))}
      </select>
    </label>
  );
}

export function SettingsDrawer({ state, prefs, onPrefs, onClose }: Props) {
  const [devices, setDevices] = useState<DeviceList | null>(null);
  const [scanning, setScanning] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const s = state?.settings;
  const [audio, setAudio] = useState(s?.audio);

  useEffect(() => {
    api.devices().then(setDevices).catch(err);
  }, []);
  useEffect(() => {
    if (s) setAudio(s.audio);
  }, [s?.audio]);

  if (!s || !audio || !state) return null;
  const dirty = JSON.stringify(audio) !== JSON.stringify(s.audio);
  const a = state.audio;
  const rescan = () => {
    setScanning(true);
    api
      .rescanDevices()
      .then((d) => {
        setDevices(d);
        const n = d.inputs.length;
        store.toast("info", `Found ${n} microphone${n === 1 ? "" : "s"}. Pick yours in the list if it isn't selected.`);
      })
      .catch(err)
      .finally(() => setScanning(false));
  };

  return (
    <div className="drawer">
      <div className="drawer-head">
        <span>Settings</span>
        <button className="tb-btn icon" onClick={onClose}>
          <Close />
        </button>
      </div>
      <div className="drawer-body">
        <section>
          <h4>Voice</h4>
          <div className="row2">
            <DeviceSelect label="Microphone" value={s.audio.input_device} list={devices?.inputs} onPick={(v) => api.audioConfig({ input_device: v }).catch(err)} />
            <DeviceSelect label="Headphones" value={s.audio.output_device} list={devices?.outputs} onPick={(v) => api.audioConfig({ output_device: v }).catch(err)} />
          </div>
          <MicCheck state={state} />
          <Tip id="rescanDevices">
            <button className="link-btn" disabled={scanning} onClick={rescan}>
              {scanning ? "Searching…" : "Scarlett missing from the lists? Find devices again"}
            </button>
          </Tip>
        </section>

        <section>
          <button className="drawer-fold" onClick={() => setAdvanced(!advanced)} aria-expanded={advanced}>
            <span>
              <span className="fold-title">Advanced audio settings</span>
              <small>
                Driver, buffer, sample rate, mic input · now {a.driver ?? a.hostapi}
                {a.late ? ` · ${a.late} clicks` : ""}
              </small>
            </span>
            <Caret className={advanced ? "open" : ""} />
          </button>
          {advanced && (
            <div className="drawer-fold-body">
              <label>
                Driver
                <select value={audio.driver} onChange={(e) => setAudio({ ...audio, driver: e.target.value as "auto" | "wasapi" })}>
                  <option value="auto">Auto · ASIO when mic + headphones share an interface (~15 ms)</option>
                  <option value="wasapi">Windows audio only (frees ASIO for Ableton)</option>
                </select>
              </label>
              <div className="row2">
                <label>
                  Buffer
                  <select value={audio.blocksize} onChange={(e) => setAudio({ ...audio, blocksize: Number(e.target.value) })}>
                    {[64, 128, 256, 512, 1024].map((b) => (
                      <option key={b} value={b}>
                        {b} smp · {((b / audio.samplerate) * 1000).toFixed(1)} ms
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Sample rate
                  <select value={audio.samplerate} onChange={(e) => setAudio({ ...audio, samplerate: Number(e.target.value) })}>
                    {[44100, 48000, 96000].map((r) => (
                      <option key={r} value={r}>
                        {r / 1000} kHz
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                Mic input
                <select value={audio.input_channel} onChange={(e) => setAudio({ ...audio, input_channel: Number(e.target.value) })}>
                  <option value={0}>Inputs 1 + 2 (automatic: follows the input your mic is on)</option>
                  <option value={1}>Input 1 only</option>
                  <option value={2}>Input 2 only</option>
                </select>
              </label>
              <label className="check">
                <input type="checkbox" checked={audio.exclusive_input} onChange={(e) => setAudio({ ...audio, exclusive_input: e.target.checked })} />
                WASAPI exclusive mode for the microphone (other apps can't use the mic; “Everything through app” turns it on by itself)
              </label>
              <label className="check">
                <input type="checkbox" checked={audio.exclusive_output} onChange={(e) => setAudio({ ...audio, exclusive_output: e.target.checked })} />
                WASAPI exclusive mode for playback (mutes every other app)
              </label>
              <div className="row-actions">
                <button className="btn primary small" disabled={!dirty} onClick={() => api.audioConfig(audio).catch(err)}>
                  Apply &amp; restart audio
                </button>
              </div>
              <div className="info">
                <div>
                  Input: {a.input ? `${a.input.device} · ${a.input.mode} · ${a.input.channels}ch · ${a.input.latency_ms.toFixed(1)} ms` : a.input_error ?? "closed"}
                </div>
                {a.input?.fallback_reason && <div className="warn">Exclusive mode refused, using shared: {a.input.fallback_reason}</div>}
                <div>Output: {a.output ? `${a.output.device} · ${a.output.mode} · ${a.output.latency_ms.toFixed(1)} ms` : a.output_error ?? "closed"}</div>
                <div>
                  clicks {a.late ?? 0} · xruns {a.xruns} · dropped blocks {a.dropped} · stream recoveries {a.recoveries ?? 0}
                </div>
              </div>
            </div>
          )}
        </section>

        <section>
          <h4>Pitch detection</h4>
          <div className="row2">
            <label>
              Algorithm
              <select value={s.pitch.algorithm} onChange={(e) => api.pitch({ algorithm: e.target.value }).catch(err)}>
                <option value="auto">Auto · MPM + harmony (recommended)</option>
                <option value="mpm">McLeod (MPM) · solo voice</option>
                <option value="yin">YIN · solo voice</option>
                <option value="salience">Harmonic salience only</option>
              </select>
            </label>
            <label>
              Voices tracked
              <select value={s.pitch.voices} onChange={(e) => api.pitch({ voices: Number(e.target.value) }).catch(err)}>
                <option value={1}>1 · lead only</option>
                <option value={2}>2 · lead + harmony</option>
                <option value={3}>3 · lead + 2 harmonies</option>
              </select>
            </label>
          </div>
          <div className="row2">
            <label>
              A4 reference
              <NumberField min={415} max={466} step={0.5} value={s.pitch.a4} onCommit={(v) => api.pitch({ a4: v }).catch(err)} />
            </label>
          </div>
          <div className="row2">
            <label>
              Lowest Hz
              <NumberField min={40} max={400} value={s.pitch.fmin} onCommit={(v) => api.pitch({ fmin: v }).catch(err)} />
            </label>
            <label>
              Highest Hz
              <NumberField min={300} max={2000} value={s.pitch.fmax} onCommit={(v) => api.pitch({ fmax: v }).catch(err)} />
            </label>
          </div>
          <label>
            Clarity threshold · {s.pitch.clarity.toFixed(2)}
            <input type="range" className="range" min={0.5} max={0.97} step={0.01} value={s.pitch.clarity} onChange={(e) => api.pitch({ clarity: Number(e.target.value) }).catch(err)} />
          </label>
        </section>

        <section>
          <h4>Display</h4>
          <div className="row2">
            <label>
              Stream rate
              <select value={s.view.fps} onChange={(e) => api.view({ fps: Number(e.target.value) }).catch(err)}>
                {[30, 60, 90, 120].map((f) => (
                  <option key={f} value={f}>
                    {f} fps
                  </option>
                ))}
              </select>
            </label>
            <label>
              Spectrogram top
              <select value={s.view.sgram_fmax} onChange={(e) => api.view({ sgram_fmax: Number(e.target.value) }).catch(err)}>
                {[3000, 5000, 8000, 12000].map((f) => (
                  <option key={f} value={f}>
                    {f / 1000} kHz
                  </option>
                ))}
              </select>
            </label>
          </div>
          <TimelineSettings />
          <label className="check">
            <input type="checkbox" checked={prefs.showSingerContour} onChange={(e) => onPrefs({ showSingerContour: e.target.checked })} />
            Dual mode: show the singer's own pitch line
          </label>
        </section>

        <AppSection />

        <section className="keys">
          <h4>Shortcuts</h4>
          <div>
            <kbd>Space</kbd> play / pause · <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> Full / Backing / Vocals · <kbd>M</kbd> <kbd>S</kbd> <kbd>D</kbd> Mic / Singer / Dual · <kbd>P</kbd> freeze · <kbd>R</kbd> record · <kbd>E</kbd> eject song · <kbd>Ctrl</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd> effects on / bypass (anywhere)
          </div>
        </section>
      </div>
    </div>
  );
}
