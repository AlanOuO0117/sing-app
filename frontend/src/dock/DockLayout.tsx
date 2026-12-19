import { createContext, memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  DockviewReact,
  getPanelData,
  type BuiltInContextMenuItem,
  type DockviewApi,
  type DockviewGroupPanel,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanelProps,
} from "dockview-react";
import "dockview-react/dist/styles/dockview.css";
import { PianoRoll } from "../components/PianoRoll";
import { Spectrogram3D } from "../components/Spectrogram3D";
import { SpectrumPanel } from "../components/SpectrumPanel";
import { TunerPanel } from "../components/TunerPanel";
import { WaveformPanel } from "../components/WaveformPanel";
import { VocalFxPanel } from "../components/fx/VocalFxPanel";
import { DockIn, Maximize, PopOut, Restore } from "../components/Icons";
import { Tip } from "../components/fx/Tip";
import { useSnapshot } from "../lib/hooks";
import type {
  AxisSide,
  FxPanelParams,
  PanelKind,
  PitchMode,
  PitchParams,
  Reference,
  SgramView,
  Source,
  SpectrogramParams,
  SpectrumParams,
  TunerParams,
  UiPrefs,
  WaveformParams,
} from "../lib/types";

/* ------------------------------------------------------------------ shared app context */
/** Only what the visualizer panels need, so the frequent backend state messages don't
 * re-render them (the effects panel reads the full state itself). */
export interface PanelCtx {
  a4: number;
  fmax: number;
  prefs: UiPrefs;
  reference: Reference | null;
  setPrefs: (p: Partial<UiPrefs>) => void;
}
const AppCtx = createContext<PanelCtx>({ a4: 440, fmax: 5000, prefs: {} as UiPrefs, reference: null, setPrefs: () => {} });
const useApp = () => useContext(AppCtx);

type WithKind<T> = T & { kind: PanelKind };

/* ------------------------------------------------------------------ small panel toolbar */
function Seg<T extends string>({ value, options, onChange, title }: { value: T; options: [T, string][]; onChange: (v: T) => void; title?: string }) {
  return (
    <div className="seg mini" title={title}>
      {options.map(([v, label]) => (
        <button key={v} className={v === value ? "on" : ""} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function Bar({ children }: { children: ReactNode }) {
  return <div className="panel-bar" onPointerDown={(e) => e.stopPropagation()}>{children}</div>;
}

const SRC_LABEL: Record<Source, string> = { mic: "Me", singer: "Singer" };
const SRC_OPTS: [Source, string][] = [
  ["mic", "Me"],
  ["singer", "Singer"],
];

export function titleFor(kind: PanelKind, p: Record<string, unknown>): string {
  switch (kind) {
    case "pitch":
      return `Pitch · ${p.mode === "dual" ? "Dual" : SRC_LABEL[p.mode as Source]}`;
    case "spectrum":
      return `Spectrum · ${p.source === "both" ? "Me vs Singer" : SRC_LABEL[p.source as Source]}`;
    case "spectrogram":
      return `Spectrogram · ${SRC_LABEL[p.source as Source]}`;
    case "waveform":
      return `Waveform · ${SRC_LABEL[p.source as Source]}`;
    case "tuner":
      return `Tuner · ${SRC_LABEL[p.source as Source]}`;
    case "fx":
      return "Vocal FX";
  }
}

/** Update a panel's params and keep its tab title in sync. */
function useUpdate<T extends object>(props: IDockviewPanelProps<WithKind<T>>) {
  return (patch: Partial<T>) => {
    const next = { ...props.params, ...patch } as WithKind<T>;
    props.api.updateParameters(next);
    props.api.setTitle(titleFor(next.kind, next as unknown as Record<string, unknown>));
  };
}

/* ------------------------------------------------------------------ panels */
function PitchDock(props: IDockviewPanelProps<WithKind<PitchParams>>) {
  const { a4, prefs, reference } = useApp();
  const p = { ...DEFAULTS.pitch, ...props.params };
  const set = useUpdate<PitchParams>(props);
  return (
    <div className="dock-panel">
      <PianoRoll params={p} onParams={set} a4={a4} reference={p.mode === "dual" ? reference : null} showSingerContour={prefs.showSingerContour} />
      <Bar>
        <Seg<PitchMode> value={p.mode} onChange={(mode) => set({ mode })} options={[["mic", "Me"], ["singer", "Singer"], ["dual", "Dual"]]} title="Whose pitch" />
        <button
          className={`chip-btn ${p.locked ? "on" : ""}`}
          title={p.locked ? "Range locked — click to follow the voice again" : "Lock the note range (stop auto-scrolling)"}
          onClick={() => set({ locked: !p.locked })}
        >
          {p.locked ? "🔒 Locked" : "Follow"}
        </button>
        <Seg<AxisSide> value={p.axis} onChange={(axis) => set({ axis })} options={[["left", "L"], ["both", "L+R"], ["right", "R"]]} title="Note labels on the left, right or both sides" />
        <button className={`chip-btn ${p.harmony ? "on" : ""}`} title="Show harmony voices (teal / violet lines)" onClick={() => set({ harmony: !p.harmony })}>
          Harmony
        </button>
      </Bar>
    </div>
  );
}

function SpectrogramDock(props: IDockviewPanelProps<WithKind<SpectrogramParams>>) {
  const { fmax } = useApp();
  const p = { ...DEFAULTS.spectrogram, ...props.params };
  const set = useUpdate<SpectrogramParams>(props);
  const [nonce, setNonce] = useState(0);
  return (
    <div className="dock-panel">
      <Spectrogram3D source={p.source} view={p.view} brightness={p.brightness} fmax={fmax} resetNonce={nonce} />
      <Bar>
        <Seg<Source> value={p.source} onChange={(source) => set({ source })} options={SRC_OPTS} />
        <Seg<SgramView>
          value={p.view}
          onChange={(view) => {
            set({ view });
            setNonce((n) => n + 1);
          }}
          options={[["top", "Top"], ["angled", "Angled"], ["low", "Low"], ["flat", "2D"]]}
          title="Camera presets — click again to snap back after orbiting"
        />
        <button className="chip-btn" title="Back to the best view (Top)" onClick={() => { set({ view: "top" }); setNonce((n) => n + 1); }}>
          ⟲ Best view
        </button>
        <label className="bright" title="Brightness">
          ☀
          <input type="range" className="range" min={0.6} max={2.5} step={0.05} value={p.brightness} style={{ ["--p" as string]: `${((p.brightness - 0.6) / 1.9) * 100}%` }} onChange={(e) => set({ brightness: Number(e.target.value) })} />
        </label>
      </Bar>
    </div>
  );
}

function SpectrumDock(props: IDockviewPanelProps<WithKind<SpectrumParams>>) {
  const { a4 } = useApp();
  const p = { ...DEFAULTS.spectrum, ...props.params };
  const set = useUpdate<SpectrumParams>(props);
  return (
    <div className="dock-panel">
      <SpectrumPanel a4={a4} source={p.source} />
      <Bar>
        <Seg<Source | "both"> value={p.source} onChange={(source) => set({ source })} options={[["mic", "Me"], ["singer", "Singer"], ["both", "Both"]]} />
      </Bar>
    </div>
  );
}

function WaveformDock(props: IDockviewPanelProps<WithKind<WaveformParams>>) {
  const p = { ...DEFAULTS.waveform, ...props.params };
  const set = useUpdate<WaveformParams>(props);
  return (
    <div className="dock-panel">
      <WaveformPanel source={p.source} />
      <Bar>
        <Seg<Source> value={p.source} onChange={(source) => set({ source })} options={SRC_OPTS} />
      </Bar>
    </div>
  );
}

function TunerDock(props: IDockviewPanelProps<WithKind<TunerParams>>) {
  const { a4 } = useApp();
  const p = { ...DEFAULTS.tuner, ...props.params };
  const set = useUpdate<TunerParams>(props);
  return (
    <div className="dock-panel">
      <TunerPanel source={p.source} a4={a4} />
      <Bar>
        <Seg<Source> value={p.source} onChange={(source) => set({ source })} options={SRC_OPTS} />
      </Bar>
    </div>
  );
}

function FxDock(props: IDockviewPanelProps<WithKind<FxPanelParams>>) {
  const { prefs, setPrefs } = useApp();
  const { state } = useSnapshot();
  const p = { ...DEFAULTS.fx, ...props.params };
  const set = useUpdate<FxPanelParams>(props);
  return (
    <div className="dock-panel dock-scroll">
      <VocalFxPanel state={state} view={p.view} onView={(view) => set({ view })} tips={prefs.showTips} onTips={(showTips) => setPrefs({ showTips })} />
    </div>
  );
}

const COMPONENTS = {
  pitch: PitchDock,
  spectrogram: SpectrogramDock,
  spectrum: SpectrumDock,
  waveform: WaveformDock,
  tuner: TunerDock,
  fx: FxDock,
} as unknown as Record<string, React.FunctionComponent<IDockviewPanelProps>>;

/* ------------------------------------------------------------------ defaults, adding, presets */
export const DEFAULTS = {
  pitch: { mode: "mic", locked: false, axis: "left", span: 25, center: 60, harmony: true } as PitchParams,
  spectrogram: { source: "mic", view: "top", brightness: 1.25 } as SpectrogramParams,
  spectrum: { source: "mic" } as SpectrumParams,
  waveform: { source: "mic" } as WaveformParams,
  tuner: { source: "mic" } as TunerParams,
  fx: { view: "simple" } as FxPanelParams,
};

type Pos = { referencePanel: string; direction: "left" | "right" | "above" | "below" | "within" } | { direction: "left" | "right" | "above" | "below" };

let seq = 0;
export function addPanel(api: DockviewApi, kind: PanelKind, params: Record<string, unknown> = {}, position?: Pos): string {
  const id = `${kind}-${Date.now().toString(36)}-${(seq++).toString(36)}`;
  const full = { ...DEFAULTS[kind], ...params, kind };
  api.addPanel({ id, component: kind, params: full, title: titleFor(kind, full), position: position as never });
  return id;
}

function sizeOf(api: DockviewApi, id: string, size: { width?: number; height?: number }): void {
  api.getPanel(id)?.group.api.setSize(size);
}

export type PresetKey = "studio" | "compare" | "coach" | "harmonics" | "meters";
export const PRESETS: { key: PresetKey; label: string; hint: string; window?: [number | null, number | null] }[] = [
  { key: "studio", label: "Studio", hint: "everything", window: [1440, 920] },
  { key: "compare", label: "Compare", hint: "me vs singer", window: [1440, 920] },
  { key: "coach", label: "Pitch Coach", hint: "dual pitch + tuner", window: [1180, 800] },
  { key: "harmonics", label: "Harmonics", hint: "two spectrograms", window: [1280, 820] },
  { key: "meters", label: "Meters Strip", hint: "waveform + spectrum", window: [null, 220] },
];

export function buildPreset(api: DockviewApi, key: PresetKey): void {
  api.clear();
  if (key === "meters") {
    const w = addPanel(api, "waveform");
    addPanel(api, "spectrum", {}, { referencePanel: w, direction: "right" });
    sizeOf(api, w, { width: 380 });
    return;
  }
  if (key === "harmonics") {
    const a = addPanel(api, "spectrogram", { source: "mic" });
    const b = addPanel(api, "spectrogram", { source: "singer" }, { referencePanel: a, direction: "right" });
    const sp = addPanel(api, "spectrum", { source: "both" }, { direction: "above" });
    sizeOf(api, sp, { height: 150 });
    void b;
    return;
  }
  if (key === "coach") {
    const pitch = addPanel(api, "pitch", { mode: "dual", axis: "both" });
    const tuner = addPanel(api, "tuner", {}, { referencePanel: pitch, direction: "right" });
    const sp = addPanel(api, "spectrum", { source: "both" }, { referencePanel: tuner, direction: "below" });
    sizeOf(api, tuner, { width: 300 });
    void sp;
    return;
  }
  if (key === "compare") {
    const pitch = addPanel(api, "pitch", { mode: "dual" });
    const sgMe = addPanel(api, "spectrogram", { source: "mic" }, { direction: "below" });
    addPanel(api, "spectrogram", { source: "singer" }, { referencePanel: sgMe, direction: "right" });
    const sp = addPanel(api, "spectrum", { source: "both" }, { direction: "above" });
    sizeOf(api, sp, { height: 150 });
    void pitch;
    return;
  }
  // studio
  const pitch = addPanel(api, "pitch");
  addPanel(api, "spectrogram", {}, { referencePanel: pitch, direction: "right" });
  const wave = addPanel(api, "waveform", {}, { direction: "above" });
  addPanel(api, "spectrum", {}, { referencePanel: wave, direction: "right" });
  sizeOf(api, wave, { height: 150, width: 420 });
  addFxPanel(api);
}

/** The effects panel, docked on the right edge (or focused if it's already open). */
export function addFxPanel(api: DockviewApi): string {
  const existing = api.panels.find((p) => (p.params as { kind?: string } | undefined)?.kind === "fx");
  if (existing) {
    existing.api.setActive();
    return existing.id;
  }
  const id = addPanel(api, "fx", {}, { direction: "right" });
  sizeOf(api, id, { width: 470 });
  return id;
}

/** The quick "Visualize" switch: point every panel at one source at once. */
export function applySourceAll(api: DockviewApi, mode: PitchMode): void {
  const src: Source = mode === "singer" ? "singer" : "mic";
  for (const panel of api.panels) {
    const params = (panel.params ?? {}) as Record<string, unknown> & { kind?: PanelKind };
    const kind = params.kind;
    if (!kind) continue;
    let patch: Record<string, unknown>;
    if (kind === "pitch") patch = { mode };
    else if (kind === "spectrum") patch = { source: mode === "dual" ? "both" : src };
    else patch = { source: src };
    const next = { ...params, ...patch };
    panel.api.updateParameters(next);
    panel.api.setTitle(titleFor(kind, next));
  }
}

/* ------------------------------------------------------------------ the dock */
const LAYOUT_KEY = "singapp.layout.v1";
const FX_ADDED_KEY = "singapp.fxPanelAdded";

const THEME: DockviewTheme = {
  name: "singapp",
  className: "dockview-theme-abyss singapp-dock",
  colorScheme: "dark",
  gap: 4,
  dndOverlayMounting: "absolute",
};

const FLOAT_W = 480;
const FLOAT_H = 320;

/** Buttons at the right of every tab bar: maximize / restore, and pop out / dock back. */
function GroupActions({ api, containerApi, group }: IDockviewHeaderActionsProps) {
  const [floating, setFloating] = useState(api.location.type === "floating");
  const [maxed, setMaxed] = useState(false);
  useEffect(() => {
    const a = api.onDidLocationChange((e) => setFloating(e.location.type === "floating"));
    const b = containerApi.onDidMaximizedGroupChange(() => setMaxed(api.location.type === "grid" && api.isMaximized()));
    return () => {
      a.dispose();
      b.dispose();
    };
  }, [api, containerApi]);
  const popOut = () => {
    if (containerApi.hasMaximizedGroup()) containerApi.exitMaximizedGroup();
    containerApi.addFloatingGroup(group, { width: FLOAT_W, height: FLOAT_H });
  };
  return (
    <div className="group-actions" onPointerDown={(e) => e.stopPropagation()}>
      {!floating && (
        <Tip id="panelMaximize">
          <button aria-label={maxed ? "Restore the layout" : "Maximize this panel"} onClick={() => (maxed ? api.exitMaximized() : api.maximize())}>
            {maxed ? <Restore /> : <Maximize />}
          </button>
        </Tip>
      )}
      <Tip id="panelPopOut">
        <button
          aria-label={floating ? "Dock back into the layout" : "Pop out into a floating window"}
          onClick={() => (floating ? api.moveTo({ position: "right" }) : popOut())}
        >
          {floating ? <DockIn /> : <PopOut />}
        </button>
      </Tip>
    </div>
  );
}

/** Tear-off, like browser tabs: a tab (or a whole tab bar) dropped where it can't dock
 * becomes a floating window at the drop point. Runs in the capture phase of `dragend`,
 * before dockview clears the drag data that says what was dragged. */
function floatOnUnhandledDrop(api: DockviewApi, root: HTMLElement): () => void {
  const onEnd = (e: DragEvent) => {
    const data = getPanelData();
    if (!data || data.viewId !== api.id || e.dataTransfer?.dropEffect !== "none") return; // docked somewhere: dockview handled it
    // the api hands out the group interface; addFloatingGroup takes the class it is
    const item = data.panelId ? api.getPanel(data.panelId) : (api.getGroup(data.groupId) as DockviewGroupPanel | undefined);
    if (!item) return;
    const r = root.getBoundingClientRect();
    const clamp = (v: number, max: number) => Math.max(0, Math.min(max, v));
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
    api.addFloatingGroup(item, {
      x: clamp(e.clientX - r.left - 60, r.width - FLOAT_W),
      y: clamp(e.clientY - r.top - 12, r.height - FLOAT_H),
      width: FLOAT_W,
      height: FLOAT_H,
    });
  };
  window.addEventListener("dragend", onEnd, true);
  return () => window.removeEventListener("dragend", onEnd, true);
}

export const DockLayout = memo(function DockLayout({ ctx, onApi }: { ctx: PanelCtx; onApi: (api: DockviewApi) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const cleanup = useRef<() => void>(() => {});
  useEffect(() => () => cleanup.current(), []);
  return (
    <AppCtx.Provider value={ctx}>
      <div className="dock-root" ref={root}>
        <DockviewReact
          className="dock-view"
          theme={THEME}
          components={COMPONENTS}
          rightHeaderActionsComponent={GroupActions}
          singleTabMode="default"
          floatingGroupBounds="boundedWithinViewport"
          getTabContextMenuItems={TAB_MENU}
          onReady={(event) => {
            const api = event.api;
            if (root.current) cleanup.current = floatOnUnhandledDrop(api, root.current);
            let restored = false;
            const saved = localStorage.getItem(LAYOUT_KEY);
            if (saved) {
              try {
                api.fromJSON(JSON.parse(saved));
                restored = api.panels.length > 0;
              } catch {
                restored = false;
              }
            }
            if (!restored) buildPreset(api, "studio");
            // layouts saved before the effects panel existed get it once
            else if (!localStorage.getItem(FX_ADDED_KEY)) addFxPanel(api);
            localStorage.setItem(FX_ADDED_KEY, "1");
            api.onDidLayoutChange(() => {
              try {
                localStorage.setItem(LAYOUT_KEY, JSON.stringify(api.toJSON()));
              } catch {
                /* storage full: ignore */
              }
            });
            onApi(api);
          }}
        />
      </div>
    </AppCtx.Provider>
  );
});

const TAB_MENU = (): BuiltInContextMenuItem[] => ["maximize", "float", "separator", "close", "closeOthers"];
