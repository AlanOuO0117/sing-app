# Sing App

Real-time vocal pitch, spectrum and harmonic visualizer for Windows, with one-click GPU vocal separation (Demucs `htdemucs`, CUDA FP16), and always-on live vocal effects (reverb, echo, EQ, compressor…) for your headphones, Discord and recordings.

```
Sing App/
  backend/                 Python DSP + CUDA server (FastAPI + WebSocket)
    server.py              entry point (REST + /ws)
    singapp/
      audio_engine.py      mic + headphones (ASIO duplex or WASAPI), Discord send, 3-mode mixer, recorder, DSP thread
      fx.py                vocal effects chain (pedalboard), Simple-panel macros, presets, A/B, audio FIFOs
      dsp.py               HPF -> RNNoise -> spectral gate -> MPM/YIN -> spectrum/spectrogram/waveform
      pitch.py             McLeod (MPM) + YIN detectors, note segmentation
      rnnoise.py           ctypes binding to rnnoise.dll (bundled by pyrnnoise)
      separation.py        yt-dlp -> ffmpeg -> htdemucs (CUDA FP16) -> cached 48 kHz stems + reference pitch
      library.py           song cache (data/library/<id>/)
      songviz.py           the singer's visuals for a whole song, analysed once per song (viz.bin)
      protocol.py          binary frame format
    tests/                 test_dsp.py, test_fx.py
    requirements.txt
  frontend/                Electron + React + TypeScript + Canvas + Three.js
    electron/main.cjs      frameless window, tray icon, start with Windows, Ctrl+Alt+F hotkey, spawns + restarts the backend
    electron/assets/       tray and app icons
    src/components/        TopBar, WaveformPanel, SpectrumPanel, PianoRoll, Spectrogram3D, SongBar, NoisePanel, SettingsDrawer
    src/lib/               feeds (mic + singer data by time), timeline (shared time window, ruler, hover readout), store, stream (socket)
    src/components/fx/     Vocal FX panel: VocalFxPanel, Knob, Graphs (EQ / dynamics / echo / reverb), Tip + help.ts (hover cards)
  data/                    created at runtime: library, recordings, settings.json, fx.json, shell.json, backend.log
```

## Setup (Windows, PowerShell)

Requires Python 3.12, Node 20+, an NVIDIA driver with CUDA 13 (use `cu128` for older drivers), and ffmpeg (or it falls back to `imageio-ffmpeg`). YouTube downloads need Deno or Node.js on PATH.

```powershell
cd backend
py -3.12 -m venv .venv
.venv\Scripts\python -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu130
.venv\Scripts\python -m pip install -r requirements.txt
.venv\Scripts\python -m pytest -q tests
cd ..\frontend
npm install
npm run app        # builds the UI and starts Electron, which launches the backend
npm run shortcuts  # "Sing App" icons on the Desktop and in the Start menu (run again after moving the folder)
```

Development with hot reload: `npm run dev`.

## Using it

- **Panels:** every visualizer is a dockable panel. Drag a tab to move it, drop it on an edge or tab bar to dock it, and drag the gaps between panels to resize them. To float a panel in its own window, click the pop-out button at the right of its tab bar, or drag its tab out and let go where nothing lights up (like tearing off a browser tab); the same button docks it back. The button next to it maximizes the panel. Right-click a tab works too. The ☰ menu adds more panels (Pitch, Spectrogram, Spectrum, Waveform or Tuner, for Me or the Singer), and Preset loads ready-made layouts: Studio, Compare, Pitch Coach, Harmonics or Meters Strip. Your layout is saved automatically.
- **Me and the Singer at once:** the mic and the singer's isolated vocals are analyzed in parallel, so each panel picks its own source. *Visualize* in the song bar switches every panel at once (keys M, S, D).
- **One timeline:** the Pitch, Waveform and Spectrogram panels show the same span of time with the same playhead, so one moment lines up across them. Drag the time ruler at the bottom of any of them left (more time) or right (less): all follow. Click the ruler to jump the song there. Settings → *Time span* does the same. Panels showing *Me* keep the playhead at the right edge (your voice has no future yet); panels following the singer put it at 70% so you see what is coming, and you can drag that white line anywhere: all panels follow.
- **Moving through the song:** the song bar's timeline shows the singer's waveform, so verses and choruses are easy to find; click or drag on it and every panel moves with you. −5s / +5s and the ← → keys skip 5 s (Shift+← → 1 s). Inside the singer's panels, drag sideways to move through the song (in Pitch, up/down still scrolls the notes; in the Spectrogram, right-drag turns the camera).
- **Hover any visualizer** for exact values under the cursor: note and Hz on Pitch, level in dB and the peak on Waveform (whose meter on the right shows the level at the playhead), frequency, note and level on Spectrogram and Spectrum, always with the time.
- **Pitch panel:**
  - **Follow / Locked** freezes the vertical scrolling.
  - Drag the note labels up or down to zoom the note range, and drag inside the plot to pan. Double-click resets.
  - **L / L+R / R** chooses which side shows note labels.
  - **Harmony** draws extra voices as teal and violet lines.
- **Harmonies and chords:** the default "Auto" detector combines McLeod with harmonic-salience multi-pitch estimation. It keeps the lead note correct where a single-voice detector jumps an octave down or gives up, and it tracks up to 2 harmony voices. You can set the number of voices in Settings.
- **Spectrogram:** the Top, Angled, Low and 2D camera presets, and ⟲ Best view (or double-click), snap the camera back. Use ☀ for brightness.
- **Eject** (⏏ next to the song title, or E) unloads the song and returns to mic-only practice.

## Vocal FX (live effects)

The **Vocal FX** panel (docked on the right; ☰ → *Vocal FX* brings it back) puts effects on your voice all the time.

**How the sound travels**

```
Scarlett mic ──► effects ──┬──► Scarlett headphones   effects only: your dry voice comes from the Direct Monitor button (zero delay)
                           ├──► Discord               voice + effects, through VB-Audio Virtual Cable
                           └──► recordings            take_…_fx.wav (and optionally take_…_mix.wav with the song)
```

- **Direct Monitor + effects** (default): keep the Scarlett's Direct Monitor button **on** and wear headphones. The app adds only the reverb / echo / chorus on top of your dry voice.
- **Everything through app**: turn Direct Monitor **off**; your whole voice goes through the computer, so you also hear the EQ and compressor (a little more delay).
- The panel shows "Effects reach your headphones in N ms". Under ~20 ms the effects feel attached to your voice; above ~35 ms they feel late. With the Scarlett's ASIO driver and Settings → Advanced audio settings → Buffer at 128 it is ~15 ms (256: ~27 ms, even fewer clicks). Sing App chooses its own buffer, whatever Focusrite Control is set to. Advanced audio settings also counts *clicks* (moments the sound came late) so you can check.

**Simple and Pro**

- **Simple**: Noise Suppression, Reverb, Echo, Chorus, Tone (Warm ↔ Bright), FX Level, a preset picker and **FX On / Bypass**. Bypass keeps only Noise Suppression: a clean voice for talking.
- **Output volume** (under the panel, and in Settings → Mic test): how loud you are in Discord and the effects recordings, 0–1000%. Above 100% the limiter keeps it from crackling. Settings → **Mic test** records 5 s from where Discord listens (CABLE Output, so Windows' volume on the cable counts), shows the take against the good zone, plays it back (as Discord hears it, or the plain mic) and suggests a volume to apply. It warns when Windows has turned the cable down.
- **Pro**: the whole chain in order (Noise Suppression → Gate → EQ → Compressor → Chorus → Echo → Reverb → Limiter), each with an on/off switch. Simple knobs are remote controls for these settings, so Pro shows exactly what Simple did.
- **Graphs** in Pro: drag the dots instead of turning knobs. EQ curve (with your live voice behind it; scroll on the Mid dot to change its width), Gate + Compressor curve (white dot = your level), Echo repeats, Reverb tail. Double-click a dot to reset it.
- **Knobs**: drag up/down, or scroll over them; Shift = fine; double-click = reset.
- **Hover** any control for half a second for a card: what it does, what it sounds like, when to use it, a good starting value. The **?** button turns the cards off.
- **Presets**: 8 built-in (Dry, Small Room, Warm Studio, Big Hall, Stadium Echo, Karaoke, Radio, Dreamy) plus your own (Save / Rename / Delete). Loading a preset keeps your Noise Suppression and Gate settings, since those are about your room. **A / B** keeps two versions of the sound to compare.
- The input meter warns "Too loud — turn the Scarlett gain knob down" when the mic clips.

**Discord setup (once)**

1. Windows Sound settings (`mmsys.cpl`) → Recording → make sure **CABLE Output** is enabled. On the Playback tab, **CABLE Input** → Properties → Levels must be **100**: Sing App sends your voice into it, so anything lower makes you quieter in Discord.
2. Discord → User Settings → Voice & Video → Input Device: **CABLE Output (VB-Audio Virtual Cable)**.
3. In the same page turn **off** Noise Suppression, Echo Cancellation and Automatic Gain Control (they cut reverb tails and squash singing; Sing App's Noise Suppression replaces them).
4. Settings → **Mic test**: sing a loud line for 5 s and press **Apply** on the suggested Output volume. Discord's Automatic Gain Control used to lift a quiet mic; with it off, this volume (0–1000%) does that job.

While Sing App is closed, Discord hears silence: switch Discord's input back to the Scarlett then.

**Always on**

- Sing App starts with Windows, hidden in the tray (Settings → App, or the tray menu, turns it off). The entry is written when the app starts, so launch it once yourself after installing.
- The ✕ button hides the window to the tray; effects and the Discord send keep running. Quit from the tray menu or ☰ → *Quit Sing App*.
- Tray icon: left-click opens the window; right-click has Effects on, Preset, Send to Discord, Start with Windows, Quit. Grey = bypassed, red dot = problem (hover for the reason).
- **Ctrl+Alt+F** toggles FX On / Bypass from anywhere (change it in Settings → App).
- While hidden, the visualizers and pitch analysis pause to save CPU (unless recording).
- If the audio engine crashes it restarts by itself (it gives up after 5 crashes in a minute: tray → Restart audio engine). If the Scarlett is unplugged or asleep, the app waits and reconnects.

## Notes

- **Audio driver:** with Settings → Advanced audio settings → Driver on *Auto*, mic and headphones on the same interface run as one ASIO stream (Focusrite USB ASIO, ~15 ms mic → headphones). Other apps keep using the Scarlett through Windows at the same time. ASIO allows one app at a time, so set Driver to *Windows audio only* before using Ableton (or another DAW) with ASIO. Without ASIO the app uses WASAPI shared mode (~50 ms mic → headphones).
- **Mic sharing:** the mic opens in WASAPI shared mode by default so other apps can use it too. *Everything through app* mode (on the WASAPI path) switches it to exclusive mode.
- **Mic input:** Settings → Advanced audio settings → Mic input picks Inputs 1 + 2 (automatic), Input 1 only, or Input 2 only. Automatic follows the input your mic is on at full level, and mixes evenly when both are in use.
- **Noise Suppression** (RNNoise) cleans what Discord and recordings get; it adds ~31 ms there and never delays your headphones. The separate *Noise* controls in the status bar only affect the pitch analysis.
- Visual latency: pitch detection needs a ~43 ms window to resolve 75 Hz, and the display refreshes at 60 Hz, so the visual delay is above 10 ms whatever the audio buffer.
- WASAPI exclusive mode can't resample, so the engine switches to the interface's own clock rate when needed. A Focusrite set to 44.1 kHz runs the whole app at 44.1 kHz. The analysis RNNoise stage only runs at 48 kHz (the effects' Noise Suppression resamples and works at any rate).
- PortAudio streams can only be opened on the thread that initialized PortAudio. The engine therefore opens and closes every stream on one dedicated `audio-ctl` thread.
- Use headphones when you sing along, because speaker bleed of the original vocal looks like real singing (and feeds back into the effects).
- Dual mode draws your live white pitch line over the singer's note blocks. The blocks are pre-computed from `vocals.wav`.
- **The singer's visuals** (pitch, waveform, spectrum, spectrogram) are analysed once per song, ahead of time, and cached as `viz.bin` in the song's folder: a few seconds for a new song, ready instantly after that. They are rebuilt when you change the pitch or spectrogram settings. This runs as a separate low-priority process, so it never disturbs your audio.
- Only download and separate songs you have the right to use.
