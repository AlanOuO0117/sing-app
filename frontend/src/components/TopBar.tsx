import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { store } from "../lib/store";
import { PRESETS, type PresetKey } from "../dock/DockLayout";
import type { BackendState, PanelKind, UiPrefs, WindowState } from "../lib/types";
import { Dropdown } from "./Dropdown";
import { Close, Gear, Grip, Logo, Menu, Minus, PauseBars, Pin, Play, Preset, RecordDot, Reposition, Square } from "./Icons";

const REPOSITION = [
  ["dock-top", "Dock to top edge"],
  ["dock-bottom", "Dock to bottom edge"],
  ["dock-left", "Dock left half"],
  ["dock-right", "Dock right half"],
  ["top-left", "Top-left corner"],
  ["top-right", "Top-right corner"],
  ["bottom-left", "Bottom-left corner"],
  ["bottom-right", "Bottom-right corner"],
  ["center", "Center"],
  ["fill", "Fill screen"],
] as const;

interface Props {
  state: BackendState | null;
  prefs: UiPrefs;
  paused: boolean;
  onPause: () => void;
  onPrefs: (p: Partial<UiPrefs>) => void;
  onPreset: (key: PresetKey) => void;
  onAddPanel: (kind: PanelKind, params: Record<string, unknown>) => void;
  onSettings: () => void;
}

const ADD: [string, PanelKind, Record<string, unknown>][] = [
  ["Vocal FX (effects)", "fx", {}],
  ["Pitch · Me", "pitch", { mode: "mic" }],
  ["Pitch · Singer", "pitch", { mode: "singer" }],
  ["Pitch · Dual (me over singer)", "pitch", { mode: "dual" }],
  ["Spectrogram · Me", "spectrogram", { source: "mic" }],
  ["Spectrogram · Singer", "spectrogram", { source: "singer" }],
  ["Spectrum · Me vs Singer", "spectrum", { source: "both" }],
  ["Spectrum · Me", "spectrum", { source: "mic" }],
  ["Waveform · Me", "waveform", { source: "mic" }],
  ["Waveform · Singer", "waveform", { source: "singer" }],
  ["Tuner · Me", "tuner", { source: "mic" }],
  ["Tuner · Singer", "tuner", { source: "singer" }],
];

export function TopBar({ state, prefs, paused, onPause, onPrefs, onPreset, onAddPanel, onSettings }: Props) {
  const bridge = window.singapp;
  const [win, setWin] = useState<WindowState>({ alwaysOnTop: false, maximized: false });
  const [now, setNow] = useState(Date.now());
  const rec = state?.recording;

  useEffect(() => {
    if (!bridge) return;
    bridge.windowState().then(setWin);
    return bridge.onWindowState(setWin);
  }, [bridge]);

  useEffect(() => {
    if (!rec?.active) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [rec?.active]);

  const recSecs = rec?.active && rec.started_at ? Math.max(0, Math.floor(now / 1000 - rec.started_at)) : 0;

  const toggleRecord = async () => {
    try {
      await api.record("toggle");
    } catch (e) {
      store.toast("error", `Record: ${(e as Error).message}`);
    }
  };

  return (
    <div className="topbar" onDoubleClick={(e) => e.target === e.currentTarget && bridge?.toggleMaximize().then(setWin)}>
      <div className="tb-brand">
        <Logo className="logo" />
        <span className="ver">v{state?.version ?? "1.0.0"}</span>
      </div>
      <span className="tb-grip" title="Drag to move">
        <Grip />
      </span>
      <button
        className="tb-btn icon"
        title="Hide to tray — effects and the Discord send keep running. Quit is in the ☰ menu or the tray icon."
        onClick={() => bridge?.hide() ?? window.close()}
      >
        <Close />
      </button>
      <button className="tb-btn icon" title="Minimize" onClick={() => bridge?.minimize()}>
        <Minus />
      </button>
      <button className="tb-btn icon" title={win.maximized ? "Restore" : "Maximize"} onClick={() => bridge?.toggleMaximize().then(setWin)}>
        <Square />
      </button>
      <Dropdown
        icon={<Preset />}
        label="Preset"
        items={PRESETS.map((p) => ({ key: p.key, label: p.label, hint: p.hint, onSelect: () => onPreset(p.key) }))}
      />
      <Dropdown
        icon={<Reposition />}
        label="Reposition"
        items={REPOSITION.map(([k, label]) => ({ key: k, label, onSelect: () => bridge?.reposition(k).then(setWin) }))}
      />
      <button
        className={`tb-btn icon ${win.alwaysOnTop ? "active" : ""}`}
        title={win.alwaysOnTop ? "Unpin (always on top is on)" : "Pin: always on top"}
        onClick={() => bridge?.setAlwaysOnTop(!win.alwaysOnTop).then(setWin)}
      >
        <Pin />
      </button>
      <button className={`tb-btn icon ${rec?.active ? "rec" : ""}`} title={rec?.active ? "Stop recording (R)" : "Record: dry mic + with effects + pitch (R)"} onClick={toggleRecord}>
        <RecordDot />
        {rec?.active && <span className="mono">{`${Math.floor(recSecs / 60)}:${String(recSecs % 60).padStart(2, "0")}`}</span>}
      </button>
      <button className={`tb-btn icon ${paused ? "active" : ""}`} title={paused ? "Resume visuals (P)" : "Freeze visuals (P)"} onClick={onPause}>
        {paused ? <Play /> : <PauseBars />}
      </button>
      <button className="tb-btn" onClick={onSettings}>
        <Gear />
        <span>Settings</span>
      </button>
      <Dropdown
        icon={<Menu />}
        label=""
        caret={false}
        align="right"
        title="Add panels / show bars"
        items={[
          ...ADD.map(([label, kind, params]) => ({ key: label, label: `+ ${label}`, onSelect: () => onAddPanel(kind, params) })),
          { key: "sep", label: "", separator: true },
          { key: "songbar", label: "Song + practice bar", checked: prefs.showSongbar, onSelect: () => onPrefs({ showSongbar: !prefs.showSongbar }) },
          { key: "statusbar", label: "Status bar", checked: prefs.showStatusbar, onSelect: () => onPrefs({ showStatusbar: !prefs.showStatusbar }) },
          { key: "sep2", label: "", separator: true },
          { key: "quit", label: "Quit Sing App (stops effects + Discord send)", onSelect: () => bridge?.quit() ?? window.close() },
        ]}
      />
      <div className="tb-drag" />
    </div>
  );
}
