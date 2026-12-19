import { useCallback, useEffect, useMemo, useState } from "react";
import type { DockviewApi } from "dockview-react";
import { SettingsDrawer } from "./components/SettingsDrawer";
import { SongBar } from "./components/SongBar";
import { StatusBar } from "./components/StatusBar";
import { TopBar } from "./components/TopBar";
import { DockLayout, PRESETS, addFxPanel, addPanel, applySourceAll, buildPreset, type PresetKey } from "./dock/DockLayout";
import { api } from "./lib/api";
import { singer } from "./lib/feeds";
import { usePrefs, useSnapshot } from "./lib/hooks";
import { store, visuals } from "./lib/store";
import { skipSong } from "./lib/timeline";
import type { PanelKind, PitchMode, Reference } from "./lib/types";

export function App() {
  const snap = useSnapshot();
  const state = snap.state;
  const [prefs, setPrefs] = usePrefs();
  const [paused, setPaused] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [reference, setReference] = useState<Reference | null>(null);
  const [backendDown, setBackendDown] = useState(false);
  const [dock, setDock] = useState<DockviewApi | null>(null);
  const [visualize, setVisualize] = useState<PitchMode | null>(null);
  const songId = state?.player.song_id ?? null;
  const refRev = state?.player.ref_rev ?? 0;

  // the singer's whole-song visuals, fetched once the backend has them for the loaded song
  const viz = state?.viz ?? null;
  singer.status = viz;
  const vizKey = viz?.ready && viz.song_id === songId ? `${viz.song_id}:${viz.key}` : null;
  useEffect(() => {
    if (!vizKey || !songId) {
      singer.clear();
      return;
    }
    if (singer.loadedKey === vizKey) return;
    let cancelled = false;
    api
      .songViz(songId)
      .then((buf) => !cancelled && singer.load(buf, vizKey))
      .catch((e) => store.toast("error", `Singer visuals: ${e.message}`));
    return () => {
      cancelled = true;
    };
  }, [vizKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // reference pitch track of the loaded song (for dual overlay)
  useEffect(() => {
    setReference(null);
    if (!songId) return;
    let cancelled = false;
    api
      .reference(songId)
      .then((r) => !cancelled && setReference(r))
      .catch((e) => store.toast("error", `Reference pitch: ${e.message}`));
    return () => {
      cancelled = true;
    };
  }, [songId, refRev]);

  useEffect(() => {
    const b = window.singapp;
    if (!b) return;
    const offExit = b.onBackendExit((code) => {
      setBackendDown(true);
      store.toast("error", `Audio engine stopped (code ${code}) — restarting it… Details in data/backend.log`);
    });
    const offReady = b.onBackendReady((ok) => {
      setBackendDown(!ok);
      if (!ok) store.toast("error", "Audio engine did not start. Check backend/.venv and data/backend.log");
    });
    // hidden in the tray: stop drawing (the main process also pauses the analysis)
    const offVisible = b.onVisible((v) => {
      visuals.hidden = !v;
    });
    return () => {
      offExit();
      offReady();
      offVisible();
    };
  }, []);

  const togglePause = useCallback(() => {
    setPaused((v) => {
      visuals.paused = !v;
      return !v;
    });
  }, []);

  const submitFile = useCallback(async (file: File) => {
    try {
      const path = window.singapp?.pathForFile(file);
      if (path) await api.separatePath(path);
      else await api.separateUpload(file);
    } catch (e) {
      store.toast("error", (e as Error).message);
    }
  }, []);

  const applyPreset = useCallback(
    (key: PresetKey) => {
      if (!dock) return;
      buildPreset(dock, key);
      const preset = PRESETS.find((p) => p.key === key);
      if (key === "meters") setPrefs({ showSongbar: false, showStatusbar: false });
      else setPrefs({ showSongbar: true, showStatusbar: true });
      if (preset?.window) window.singapp?.setSize(preset.window[0], preset.window[1]);
      setVisualize(null);
    },
    [dock, setPrefs],
  );

  const addDockPanel = useCallback(
    (kind: PanelKind, params: Record<string, unknown>) => {
      if (!dock) return;
      if (kind === "fx") {
        addFxPanel(dock);
        return;
      }
      const active = dock.activePanel;
      addPanel(dock, kind, params, active ? { referencePanel: active.id, direction: "right" } : undefined);
    },
    [dock],
  );

  const visualizeAll = useCallback(
    (mode: PitchMode) => {
      if (!dock) return;
      applySourceAll(dock, mode);
      setVisualize(mode);
    },
    [dock],
  );

  // keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key.toLowerCase();
      const fail = (err: Error) => store.toast("error", err.message);
      if (k === " ") {
        e.preventDefault();
        if (songId) api.transport("toggle").catch(fail);
      } else if (k === "arrowleft" || k === "arrowright") {
        e.preventDefault();
        skipSong((k === "arrowleft" ? -1 : 1) * (e.shiftKey ? 1 : 5));
      } else if (k === "1" || k === "2" || k === "3") {
        if (songId) api.mix({ mode: ({ "1": "full", "2": "karaoke", "3": "study" } as const)[k] }).catch(fail);
      } else if (k === "m") visualizeAll("mic");
      else if (k === "s") visualizeAll("singer");
      else if (k === "d") visualizeAll("dual");
      else if (k === "p") togglePause();
      else if (k === "r") api.record("toggle").catch(fail);
      else if (k === "e" && songId) api.unload().catch(fail);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [songId, togglePause, visualizeAll]);

  // drag & drop audio files anywhere on the window (dock panels use their own DnD: only react to files)
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const f = e.dataTransfer?.files?.[0];
      if (f) submitFile(f);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, [submitFile]);

  const a4 = state?.settings.pitch.a4 ?? 440;
  const fmax = state?.settings.view.sgram_fmax ?? 5000;
  const ctx = useMemo(() => ({ a4, fmax, prefs, reference, setPrefs }), [a4, fmax, prefs, reference, setPrefs]);

  return (
    <div className={`app ${paused ? "paused" : ""}`}>
      <TopBar
        state={state}
        prefs={prefs}
        paused={paused}
        onPause={togglePause}
        onPrefs={setPrefs}
        onPreset={applyPreset}
        onAddPanel={addDockPanel}
        onSettings={() => setSettingsOpen((o) => !o)}
      />

      {prefs.showSongbar && <SongBar state={state} onSubmitFile={submitFile} visualize={visualize} onVisualize={visualizeAll} />}

      <div className="dock-wrap">
        <DockLayout ctx={ctx} onApi={setDock} />
      </div>

      {prefs.showStatusbar && <StatusBar state={state} connected={snap.connected} />}

      {settingsOpen && <SettingsDrawer state={state} prefs={prefs} onPrefs={setPrefs} onClose={() => setSettingsOpen(false)} />}

      {dragging && (
        <div className="drop-overlay">
          <div>Drop to separate vocals on the GPU</div>
        </div>
      )}

      {!snap.connected && <div className="offline">{backendDown ? "Audio engine stopped — restarting it…" : "Connecting to the audio engine…"}</div>}

      <div className="toasts">
        {snap.toasts.map((t) => (
          <div key={t.id} className={`toast ${t.level}`}>
            {t.message}
          </div>
        ))}
      </div>
    </div>
  );
}
