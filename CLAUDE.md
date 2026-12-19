# Sing App: notes for agents

README.md covers the layout, setup and what every feature does for the user. This file holds what the code doesn't say.

## Principles and goal of the code

The goal: an app that is easy to manage, efficient, and free of code slop, where no change breaks an existing feature.

- **Easy to manage.** Put new code where that concern already lives, or in one small module with one job (like `mictest.py`). Reuse what exists (`lib/meter.ts`, `lib/feeds.ts`, `lib/timeline.ts`, `Tip`, `AudioFifo`) instead of adding a second version. One control per setting: show the same component in two places rather than writing a second control.
- **Efficient.** Respect the audio invariants below: nothing heavy in the audio callback, and nothing that re-renders React on every frame. Measure before and after when a change touches the audio path or the draw loops.
- **No slop.** No dead code, unused options, speculative abstractions, defensive checks for things that can't happen, or comments that only repeat the code. Comments say why. Remove what a change makes obsolete, and migrate saved settings when a key changes (see `fx.py` `_load`).
- **Never break a feature.** Run the backend tests and `npx tsc --noEmit` before calling a change done. Add a test for new logic, then `npm run build` and check the UI in the browser pane against a test backend (see Testing below).
- **Work on a branch.** Keep `master` as the last known-good state, so the user can always go back.

## The user

A singer who is new to audio tools. Every UI control is written for a beginner:
- Each new control gets a hover card entry in `frontend/src/components/fx/help.ts` (what it does / sounds like / when to use / good start).
- Lead with one recommended setting or rule, and keep any setup step one-time.

## Audio engine invariants (`backend/singapp/audio_engine.py`)

- **One control thread.** Every PortAudio stream opens and closes on the `audio-ctl` thread (`@_on_ctl`). `SD_ENABLE_ASIO=1` is set before `import sounddevice`, because the ASIO build is chosen at import.
- **ASIO duplex.** When mic and headphones share an interface with an ASIO driver, `in_stream is out_stream` (one `sd.Stream`, `self.duplex = True`). `close_input()` and `close_output()` both close that one stream, and `open_output()` is a no-op. Recovery goes through the input side.
- **Nothing heavy in the backend process.** The audio callbacks are Python and share one GIL with every thread there; a busy thread makes the headphones click. So separation (`separation.py`), the singer's visuals (`songviz.py`) and the live mic analysis (`live_analysis.py`) each run as a child process (`child.py`), and the remaining mic-side threads take ~10 ms batches (`_take_batch`). Keep Python's default 5 ms switch interval: 0.5 ms measured 10x more clicks. Measure with `state.audio.late` (late ASIO callbacks = clicks; Settings → Advanced audio settings shows it).
- **ASIO buffer size is ours** (`settings.audio.blocksize`), not the driver's: Focusrite Control can be left at 16 samples, which no Python callback can keep up with.
- **Latency budget.** The headphone path is mic → `fx.process_monitor` → headphones inside the audio callback, about 15 ms on the Scarlett. The effects must stay under ~35 ms behind the Direct Monitor voice, or they feel detached (the user reported exactly this at 80 ms). Heavy or buffered work, such as RNNoise, belongs on the `fx-full` worker (`_fx_loop`), which feeds Discord and the recordings.
- **Two chains.** `FxEngine` runs `mon_chain` (no Noise Suppression; in the callback) and `full_chain` (with it; on the worker). API threads only edit `fx.s` and call `_push_params()`. Each chain re-applies the versioned snapshot itself, so pedalboard plugins are only touched by the thread that runs them.
- **Cross-clock streams.** Streams on another device's clock (Discord via VB-Cable, and the WASAPI headphone path) read through `AudioFifo.pull_adaptive`, which corrects drift by ±1–2 samples per block.
- **Live analysis is the mic only.** The singer is analysed per song ahead of time by `singapp/songviz.py`, run as its own low-priority process (`python -m singapp.songviz`) that splits the song into frame-aligned chunks with a 3 s warm-up each. `tests/test_songviz.py::test_parallel_chunks_match_one_pass` guards the chunking. Bump `VIZ_VERSION` when the analysis or the file format changes.
- **Frames carry new columns, not snapshots.** `server.py`'s per-client queue must not drop frames casually (a dropped frame is a hole in every panel). Live hop timestamps jitter by milliseconds, so `frontend/src/lib/feeds.ts` numbers live columns one after another from `state.analysis.hop_rate` and only re-syncs to the clock after a real gap.
- `Cleanup` (RNNoise inside a stream at any rate) has a measured internal delay of 960 samples at 48 kHz and a primed output FIFO. `tests/test_fx.py::test_cleanup_never_underruns` guards both.

## Frontend / Electron

- Visualizers draw from `lib/feeds.ts` (what a voice looked like at time t) on the window from `lib/timeline.ts` (span, playhead, ruler, hover readout), shared by every time panel. Keep new time-based panels on those two instead of their own buffers. They read data in their animation frames, never through React state; the visualizer panels get only `PanelCtx` (a4, fmax, prefs, reference), so backend state messages don't re-render them.
- Electron loads `frontend/dist`. Run `npm run build` (in `frontend/`) after UI changes, or the app keeps the old UI.
- Changes to `electron/main.cjs` or the backend take effect only after the user quits Sing App from the tray and starts it again.
- `main.cjs` owns the tray, start-with-Windows, the global hotkey, the backend crash restarts, and pausing analysis while hidden (`POST /api/visuals`). It talks to the backend over HTTP with the session token, independently of the renderer.

## Testing on this machine

- The user's own Sing App usually runs on port 8765 (with a token) and holds the Scarlett's ASIO driver and the Discord cable. Start test backends on port **8799** with `SINGAPP_DATA_DIR` pointing at a scratch folder (the `backend-test` launch config uses `data/test`) whose `fx.json` has `discord.send = false`. Otherwise the test backend puts a second copy of the user's voice into their Discord call.
- Launch config `backend-test` starts such a backend; its data folder is set in `.claude/launch.json` (`env.SINGAPP_DATA_DIR`), with WASAPI only so the Scarlett's ASIO stays with the user's app. Copy a song folder from `data/library` there to test the singer panels, and set playback volume to 0.
- UI in the browser pane: launch config `ui` (Vite), then open `http://127.0.0.1:5173/?port=8799`. Without the Electron bridge, tray/hotkey/hide calls are no-ops.
- The computer-use tool can't see the Electron window or tray menu. Check `main.cjs` behaviour through `data/backend.log`, the `data/*.json` files it writes, and HTTP.
- An Electron launched from Claude's sandbox writes its start-with-Windows entry to a private registry copy. Only the user's own launch registers it for real.
- Backend tests: `backend/.venv/Scripts/python.exe -m pytest -q backend/tests`. Frontend types: `npx tsc --noEmit` in `frontend/`.
