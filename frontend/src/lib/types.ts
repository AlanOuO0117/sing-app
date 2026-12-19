/** Analysis chain: my microphone or the original singer's isolated vocals. */
export type Source = "mic" | "singer";
/** Pitch panel: one source, or my line over the singer's note blocks. */
export type PitchMode = Source | "dual";
export type MixMode = "full" | "karaoke" | "study";

export interface WindowState {
  alwaysOnTop: boolean;
  maximized: boolean;
}

export interface ShellSettings {
  startWithWindows: boolean;
  hotkey: string;
  hotkeyError: string | null;
  restarts: number;
}

export interface SingAppBridge {
  config: { port: number; token: string; platform: string };
  minimize(): Promise<void>;
  hide(): Promise<void>;
  getShell(): Promise<ShellSettings>;
  setShell(patch: Partial<Pick<ShellSettings, "startWithWindows" | "hotkey">>): Promise<ShellSettings>;
  restartBackend(): Promise<void>;
  onVisible(cb: (visible: boolean) => void): () => void;
  onShellSettings(cb: (s: ShellSettings) => void): () => void;
  toggleMaximize(): Promise<WindowState>;
  quit(): Promise<void>;
  setAlwaysOnTop(on: boolean): Promise<WindowState>;
  windowState(): Promise<WindowState>;
  reposition(preset: string): Promise<WindowState>;
  setSize(width: number | null, height: number | null): Promise<void>;
  showInFolder(path: string): Promise<void>;
  pathForFile(file: File): string | null;
  onBackendReady(cb: (ok: boolean) => void): () => void;
  onBackendExit(cb: (code: number) => void): () => void;
  onWindowState(cb: (s: WindowState) => void): () => void;
}

declare global {
  interface Window {
    singapp?: SingAppBridge;
  }
}

export interface StreamInfo {
  device: string;
  mode: "exclusive" | "shared" | "ASIO";
  channels?: number;
  latency_ms: number;
  fallback_reason?: string | null;
}

export interface Job {
  id: string;
  kind: "url" | "file";
  source: string;
  title: string;
  song_id: string | null;
  status: "queued" | "running" | "done" | "error";
  stage: string;
  progress: number;
  message: string;
  error: string | null;
  cached: boolean;
  device: string | null;
  precision: string | null;
  started: number;
  finished: number | null;
}

export interface Settings {
  audio: {
    input_device: string | null;
    output_device: string | null;
    samplerate: number;
    blocksize: number;
    exclusive_input: boolean;
    exclusive_output: boolean;
    driver: "auto" | "wasapi";
    input_channel: number;
  };
  noise: { enabled: boolean; strength: number; highpass: boolean; highpass_hz: number; rnnoise: boolean };
  pitch: { algorithm: "auto" | "mpm" | "yin" | "salience"; voices: number; fmin: number; fmax: number; clarity: number; a4: number };
  view: { fps: number; sgram_fmax: number };
}

export interface BackendState {
  version: string;
  audio: {
    hostapi: string;
    samplerate: number;
    blocksize: number;
    input: StreamInfo | null;
    output: StreamInfo | null;
    input_error: string | null;
    output_error: string | null;
    xruns: number;
    /** Headphone callbacks that came a buffer late (audible clicks). */
    late: number;
    recoveries?: number;
    restarts?: number;
    dropped: number;
    exclusive_input?: boolean;
    driver?: "ASIO" | "WASAPI";
    asio_error?: string | null;
  };
  rnnoise: { available: boolean; error: string | null };
  fx: FxState;
  mictest: MicTestState;
  player: {
    song_id: string | null;
    title: string | null;
    duration: number;
    position: number;
    playing: boolean;
    mode: MixMode;
    volume: number;
    ref_rev: number;
  };
  recording: { active: boolean; path: string | null; files?: string[]; started_at: number | null };
  calibrating: boolean;
  /** How the live mic frames are spaced: hops per second, hops per frame. */
  analysis: { hop_rate: number; hops_per_frame: number };
  settings: Settings;
  jobs: Job[];
  /** The singer's whole-song visuals (backend songviz.py). */
  viz: VizStatus;
  gpu: {
    checked: boolean;
    cuda: boolean | null;
    name: string | null;
    torch: string | null;
    cuda_version?: string | null;
    error?: string;
  };
}

/* ------------------------------------------------------------------ vocal effects */
export type FxParams = Record<string, number | boolean>;
export type MonitorMode = "direct" | "app";
export type MacroName = "reverb" | "echo" | "chorus" | "tone";

export interface MicTestResult {
  verdict: "good" | "quiet" | "clip" | "silent";
  /** Suggested volume, null when nobody was heard. */
  recommended: number | null;
  /** The volume the take was recorded at. */
  volume: number;
  /** "cable": recorded where Discord listens (CABLE Output); "app": Sing App's own output (Discord send off). */
  source: "cable" | "app";
  /** How much quieter the cable delivers than Sing App sent (Windows' cable volume), or null. */
  cable_loss_db: number | null;
  mic_peak_db: number;
  out_loud_db: number;
  target_db: number;
  /** Peak level of the take as Discord heard it, in dBFS, left to right. */
  envelope_db: number[];
}

export interface MicTestState {
  phase: "idle" | "recording" | "done" | "playing";
  seconds: number;
  which: "fx" | "raw";
  result: MicTestResult | null;
}

export interface FxState {
  available: boolean;
  error: string | null;
  cleanup_error: string | null;
  latency_ms: number;
  params: FxParams;
  macros: Record<MacroName, number>;
  bypass: boolean;
  monitor_mode: MonitorMode;
  monitor_level: number;
  /** Your voice in Discord and recordings: 1 = 100%, up to volume_max. */
  volume: number;
  volume_max: number;
  discord: { send: boolean; device: string | null; send_song: boolean };
  discord_stream: { device: string; mode: string; latency_ms: number } | null;
  discord_error: string | null;
  record_fx: boolean;
  record_mix: boolean;
  preset: string | null;
  modified: boolean;
  presets: { name: string; builtin: boolean }[];
  ab_active: "A" | "B";
  ab_ready: boolean;
  spec: Record<string, { default: number; min: number; max: number }>;
  switch_defaults: Record<string, boolean>;
  monitor_underruns: number;
  discord_underruns: number;
  monitor_ms: number | null;
  fx_dropped: number;
}

export interface VizStatus {
  song_id: string | null;
  /** Analysis settings the visuals were made with; changes when they are rebuilt. */
  key: string | null;
  ready: boolean;
  progress: number;
  error: string | null;
}

export interface Meters {
  in_peak: number;
  in_rms: number;
  out_peak: number;
  clip: boolean;
}

export interface Transport {
  position: number;
  duration: number;
  playing: boolean;
}

export interface SongEntry {
  id: string;
  title: string;
  duration: number;
  source: string;
  created: number;
}

export interface Reference {
  hop: number;
  t0: number;
  midi: (number | null)[];
  notes: [number, number, number][];
}

export interface DeviceList {
  hostapi: string;
  inputs: { index: number; name: string; channels: number; default: boolean; default_samplerate: number }[];
  outputs: { index: number; name: string; channels: number; default: boolean; default_samplerate: number }[];
}

export interface UiPrefs {
  showSongbar: boolean;
  showStatusbar: boolean;
  showSingerContour: boolean;
  showTips: boolean;
}

/* ------------------------------------------------------------------ dock panels */
export type AxisSide = "left" | "right" | "both";
export type SgramView = "top" | "angled" | "low" | "flat";

export interface PitchParams {
  mode: PitchMode;
  locked: boolean; // freeze the vertical auto-follow
  axis: AxisSide;
  span: number; // semitones shown
  center: number; // midi at the vertical centre (used while locked)
  harmony: boolean; // draw harmony voices
}
export interface SpectrogramParams {
  source: Source;
  view: SgramView;
  brightness: number; // 0.5 .. 2.5
}
export interface SpectrumParams {
  source: Source | "both";
}
export interface WaveformParams {
  source: Source;
}
export interface TunerParams {
  source: Source;
}

export interface FxPanelParams {
  view: "simple" | "pro";
}

export type PanelKind = "pitch" | "spectrogram" | "spectrum" | "waveform" | "tuner" | "fx";
