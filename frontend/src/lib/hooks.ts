import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";
import { store, visuals, type Snapshot } from "./store";
import type { UiPrefs } from "./types";

export type DrawFn = (ctx: CanvasRenderingContext2D, w: number, h: number, dt: number) => void;

/** 2D canvas that tracks its CSS size at device-pixel resolution and redraws every animation frame. */
export function useRafCanvas(draw: DrawFn) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    if (!ctx) return;
    let w = 1;
    let h = 1;
    let dpr = 1;
    const resize = () => {
      dpr = window.devicePixelRatio || 1;
      w = Math.max(1, canvas.clientWidth);
      h = Math.max(1, canvas.clientHeight);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      if (!visuals.hidden) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        drawRef.current(ctx, w, h, dt);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);
  return ref;
}

export interface Point {
  x: number;
  y: number;
}

/** Pointer position over an element (null when outside), for hover readouts drawn by canvases. */
export function useHover<T extends HTMLElement>() {
  const pos = useRef<Point | null>(null);
  const handlers = {
    onPointerMove: (e: PointerEvent<T>) => {
      const r = e.currentTarget.getBoundingClientRect();
      pos.current = { x: e.clientX - r.left, y: e.clientY - r.top };
    },
    onPointerLeave: () => (pos.current = null),
  };
  return [pos, handlers] as const;
}

export function useSnapshot(): Snapshot {
  return useSyncExternalStore(store.subscribe, store.get);
}

const DEFAULT_PREFS: UiPrefs = {
  showSongbar: true,
  showStatusbar: true,
  showSingerContour: true,
  showTips: true,
};

export function usePrefs(): [UiPrefs, (patch: Partial<UiPrefs>) => void] {
  const [prefs, setPrefs] = useState<UiPrefs>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("singapp.prefs.v2") || "{}");
      return { ...DEFAULT_PREFS, ...raw };
    } catch {
      return DEFAULT_PREFS;
    }
  });
  const update = useCallback((patch: Partial<UiPrefs>) => {
    setPrefs((p) => {
      const next = { ...p, ...patch };
      localStorage.setItem("singapp.prefs.v2", JSON.stringify(next));
      return next;
    });
  }, []);
  return [prefs, update];
}

/** Close a popover when clicking outside of it. */
export function useClickOutside<T extends HTMLElement>(open: boolean, onClose: () => void) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", h);
    window.addEventListener("keydown", k);
    return () => {
      window.removeEventListener("mousedown", h);
      window.removeEventListener("keydown", k);
    };
  }, [open, onClose]);
  return ref;
}
