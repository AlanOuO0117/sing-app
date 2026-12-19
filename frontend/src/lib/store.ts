/* ------------------------------------------------------------------ app state
 * Backend state, transport and toasts (React reads them with useSnapshot), plus
 * two small mutable objects canvases read every frame without re-rendering.
 */
import type { BackendState, Transport } from "./types";

/** Global "freeze visuals" switch (top bar pause button); `hidden` while the window sits in the tray. */
export const visuals = { paused: false, hidden: false };

/** Latest effects-panel levels (dBFS), pushed by the backend ~20 times a second. */
export const meters = { in_peak: -120, in_rms: -120, out_peak: -120, clip: false, at: 0 };

export interface Toast {
  id: number;
  level: "info" | "error";
  message: string;
}

export interface Snapshot {
  connected: boolean;
  state: BackendState | null;
  transport: Transport;
  transportAt: number;
  toasts: Toast[];
}

type Listener = () => void;

class Store {
  snap: Snapshot = {
    connected: false,
    state: null,
    transport: { position: 0, duration: 0, playing: false },
    transportAt: performance.now(),
    toasts: [],
  };
  /** Where the user is dragging (`held`) or just sent the song; NaN = follow the backend.
   * Everything follows it at once, before the backend's next transport tick confirms the seek. */
  preview = { pos: NaN, at: 0, held: false };
  private listeners = new Set<Listener>();
  private toastId = 0;

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  get = () => this.snap;

  set(patch: Partial<Snapshot>): void {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((l) => l());
  }

  toast(level: Toast["level"], message: string): void {
    const t = { id: ++this.toastId, level, message };
    this.set({ toasts: [...this.snap.toasts, t].slice(-4) });
    setTimeout(() => this.set({ toasts: this.snap.toasts.filter((x) => x.id !== t.id) }), level === "error" ? 7000 : 3500);
  }

  /** Song position extrapolated from the last 10 Hz transport tick (or from a seek in flight). */
  songPosition(): number {
    const { transport, transportAt } = this.snap;
    const p = this.preview;
    if (p.held) return p.pos;
    const [pos, at] = Number.isNaN(p.pos) ? [transport.position, transportAt] : [p.pos, p.at];
    if (!transport.playing) return pos;
    return Math.min(transport.duration, pos + (performance.now() - at) / 1000);
  }
}

export const store = new Store();
