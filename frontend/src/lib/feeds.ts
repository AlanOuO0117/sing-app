/* ------------------------------------------------------------------ analysis feeds
 * Every visualizer asks one question: "what did this voice look like at time t?"
 * A Feed answers it the same way for both voices:
 *   mic    live frames from the WebSocket, kept in ring buffers, on the engine clock
 *   singer the whole song analysed ahead of time (backend singapp/songviz.py), on the
 *          song clock, so panels can show what comes after the playhead
 * Column k of a Series sits at time t0 + k / rate. Panels map pixel -> time ->
 * column, so frames that arrive late or in bursts never shift the picture.
 * Nothing here goes through React: canvases read it in their animation frames.
 */
import { store } from "./store";
import type { VizStatus } from "./types";

type Typed = Float32Array | Uint8Array;
const f32 = (n: number) => new Float32Array(n);
const u8 = (n: number) => new Uint8Array(n);

/** Spectrum columns are stored as bytes: 0.5 dB steps upward from -120 dBFS (as in songviz.py). */
export const specDb = (v: number) => v / 2 - 120;

/** Evenly spaced columns of `width` values each. */
export class Series<A extends Typed = Typed> {
  private constructor(
    readonly width: number,
    readonly data: A,
    readonly rate: number,
    readonly t0: number,
    /** Ring buffers only: which column each slot holds right now. */
    private readonly stamps: Float64Array | null,
  ) {}

  /** A fixed array (the song): columns 0 .. n-1. */
  static fixed<A extends Typed>(width: number, data: A, rate: number, t0: number): Series<A> {
    return new Series(width, data, rate, t0, null);
  }

  /** A ring of `cap` columns for live data, indexed by absolute column number. */
  static ring<A extends Typed>(width: number, cap: number, rate: number, make: (n: number) => A): Series<A> {
    return new Series(width, make(width * cap), rate, 0, new Float64Array(cap).fill(NaN));
  }

  static empty<A extends Typed>(make: (n: number) => A): Series<A> {
    return new Series(0, make(0), 1, 0, null);
  }

  private get cap(): number {
    return this.width ? this.data.length / this.width : 0;
  }

  /** Nearest column to time t. */
  index(t: number): number {
    return Math.round((t - this.t0) * this.rate);
  }

  time(k: number): number {
    return this.t0 + k / this.rate;
  }

  /** Offset of column k in `data`, or -1 when it isn't stored. */
  at(k: number): number {
    const cap = this.cap;
    if (!this.stamps) return k >= 0 && k < cap ? k * this.width : -1;
    const slot = ((k % cap) + cap) % cap;
    return this.stamps[slot] === k ? slot * this.width : -1;
  }

  /** Newest stored column at or before time t, looking back at most `back` columns; -1 if none. */
  latest(t: number, back: number): number {
    const k = this.index(t);
    for (let i = 0; i <= back; i++) {
      const o = this.at(k - i);
      if (o >= 0) return o;
    }
    return -1;
  }

  /** Ring buffers: claim column k and return where to write its values. */
  write(k: number): number {
    const cap = this.cap;
    const slot = ((k % cap) + cap) % cap;
    this.stamps![slot] = k;
    return slot * this.width;
  }
}

export interface Feed {
  /** Per analysis hop (~240/s): lead, harmony 2, harmony 3 in Hz; 0 = silent. */
  readonly pitch: Series<Float32Array>;
  /** Per hop: waveform min, max, tone 0..1 (warm .. bright). */
  readonly wave: Series<Float32Array>;
  /** Per frame (~60/s): spectrum, log 20 Hz..20 kHz, bytes (see `specDb`). */
  readonly spec: Series<Uint8Array>;
  /** Per frame: spectrogram column, linear 0..sgram_fmax, 0..255. */
  readonly sgram: Series<Uint8Array>;
  /** Time "now" on this feed's clock (s). */
  now(): number;
  /** Something to draw yet? */
  readonly ready: boolean;
  /** Why there is nothing to draw (shown in an empty panel). */
  readonly hint: string;
  /** Whether this feed runs on the song clock (rulers then show song time). */
  readonly songClock: boolean;
  /** Is the voice sounding now? (The singer is silent while the song is stopped.) */
  readonly running: boolean;
}

/* ------------------------------------------------------------------ song clock */
let clock = 0;
let clockAt = 0;

/** Song position, smoothed: the 10 Hz transport ticks would otherwise make the
 * picture stutter. Small corrections are eased in; jumps, and a position the user is
 * dragging, are taken at once. */
export function songNow(): number {
  const raw = store.songPosition();
  const at = performance.now();
  if (!store.snap.transport.playing || !Number.isNaN(store.preview.pos)) {
    clock = raw;
  } else {
    const predicted = clock + (at - clockAt) / 1000;
    clock = Math.abs(raw - predicted) > 0.15 ? raw : predicted + (raw - predicted) * 0.05;
  }
  clockAt = at;
  return clock;
}

export const songLoaded = () => !!store.snap.state?.player.song_id;
export const songPlaying = () => store.snap.transport.playing;

/* ------------------------------------------------------------------ my microphone */
const LIVE_SECONDS = 40; // > the longest time span a panel can show (30 s)
const PITCH_STRIDE = 5; // protocol: dt, hz, clarity, hz2, hz3
/** Live columns are numbered one after another; only a gap or drift beyond this re-syncs them to the clock. */
const RESYNC_S = 0.05;

export class LiveFeed implements Feed {
  readonly songClock = false;
  pitch: Series<Float32Array> = Series.empty(f32);
  wave: Series<Float32Array> = Series.empty(f32);
  /** Song time of each hop (NaN while no song plays): places my line over the singer's notes. */
  songT: Series<Float32Array> = Series.empty(f32);
  spec: Series<Uint8Array> = Series.empty(u8);
  sgram: Series<Uint8Array> = Series.empty(u8);
  /** Latest spectrum in dBFS (the EQ graph draws it behind its curve). */
  lastSpectrum = new Float32Array(0);

  t = 0; // engine time of the newest frame
  arrival = 0; // performance.now() when it arrived
  rmsDb = -120;
  gate = false;
  framesReceived = 0;
  fps = 0;
  /** Number the next hop / frame column gets (NaN = take it from the clock). */
  private nextHop = NaN;
  private nextFrame = NaN;
  private fpsFrames = 0;
  private fpsStart = performance.now();

  get ready(): boolean {
    return this.framesReceived > 0;
  }
  get running(): boolean {
    return this.ready;
  }
  get hint(): string {
    return "Waiting for the microphone…";
  }

  /** Engine time "now", extrapolated between frames (capped so a stall freezes). */
  now(): number {
    return this.t + Math.min(0.08, (performance.now() - this.arrival) / 1000);
  }

  /** (Re)build the rings when the stream's shape is first seen or changes (sample rate,
   * display rate or spectrogram size). */
  private setup(hopRate: number, hopsPerFrame: number, nSpec: number, nSg: number): void {
    const frameRate = hopRate / hopsPerFrame;
    const same = this.pitch.rate === hopRate && this.spec.rate === frameRate;
    if (same && this.spec.width === nSpec && this.sgram.width === nSg) return;
    const hops = Math.ceil(hopRate * LIVE_SECONDS);
    const frames = Math.ceil(frameRate * LIVE_SECONDS);
    this.pitch = Series.ring(3, hops, hopRate, f32);
    this.wave = Series.ring(3, hops, hopRate, f32);
    this.songT = Series.ring(1, hops, hopRate, f32);
    this.spec = Series.ring(nSpec, frames, frameRate, u8);
    this.sgram = Series.ring(nSg, frames, frameRate, u8);
    this.nextHop = this.nextFrame = NaN;
  }

  /** Column number for a column stamped at time t: the next in sequence, unless the
   * stream skipped or drifted. (Live stamps jitter by milliseconds with the audio
   * callbacks, so numbering by the stamp alone would leave holes and doubles.) */
  private static number(next: number, s: Series, t: number): number {
    return Number.isNaN(next) || Math.abs(s.time(next) - t) > RESYNC_S ? s.index(t) : next;
  }

  /** Decode one protocol-v2 frame (see backend singapp/protocol.py). */
  ingest(buf: ArrayBuffer, dv: DataView): void {
    const t = dv.getFloat64(4, true);
    const songT = dv.getFloat64(12, true);
    this.rmsDb = dv.getFloat32(20, true);
    this.gate = dv.getFloat32(24, true) > 0.5;
    const nP = dv.getUint16(28, true);
    const nW = dv.getUint16(30, true);
    const nS = dv.getUint16(32, true);
    const nG = dv.getUint16(34, true);
    const f = new Float32Array(buf, 36, nP * PITCH_STRIDE + nW * 3 + nS + nG);
    // one pitch row and one waveform column per hop; the backend states the hop rate
    const rate = store.snap.state?.analysis;
    if (nP !== nW || !rate) return; // not a frame this version understands, or no state yet
    this.setup(rate.hop_rate, rate.hops_per_frame, nS, nG);

    const waveAt = nP * PITCH_STRIDE;
    const hopDt = 1 / this.pitch.rate;
    for (let i = 0; i < nP; i++) {
      const o = i * PITCH_STRIDE;
      const back = (nP - 1 - i) * hopDt; // the newest hop is at t
      const k = LiveFeed.number(this.nextHop, this.pitch, t - back);
      this.nextHop = k + 1;
      const p = this.pitch.write(k);
      this.pitch.data[p] = f[o + 1];
      this.pitch.data[p + 1] = f[o + 3];
      this.pitch.data[p + 2] = f[o + 4];
      const w = this.wave.write(k);
      this.wave.data.set(f.subarray(waveAt + i * 3, waveAt + i * 3 + 3), w);
      this.songT.data[this.songT.write(k)] = songT - back; // NaN while no song plays
    }
    let o = waveAt + nW * 3;
    const kf = LiveFeed.number(this.nextFrame, this.spec, t);
    this.nextFrame = kf + 1;
    if (nS) {
      if (this.lastSpectrum.length !== nS) this.lastSpectrum = new Float32Array(nS);
      const s = this.spec.write(kf);
      for (let i = 0; i < nS; i++) {
        const db = f[o + i];
        this.lastSpectrum[i] = db;
        this.spec.data[s + i] = Math.max(0, Math.min(255, Math.round((db + 120) * 2)));
      }
      o += nS;
    }
    if (nG) {
      const g = this.sgram.write(kf);
      for (let i = 0; i < nG; i++) this.sgram.data[g + i] = Math.max(0, Math.min(255, Math.round(f[o + i] * 255)));
    }

    this.t = t;
    const now = performance.now();
    this.arrival = now;
    this.framesReceived++;
    this.fpsFrames++;
    if (now - this.fpsStart >= 1000) {
      this.fps = (this.fpsFrames * 1000) / (now - this.fpsStart);
      this.fpsFrames = 0;
      this.fpsStart = now;
    }
  }
}

/* ------------------------------------------------------------------ the original singer */
export class SongFeed implements Feed {
  readonly songClock = true;
  pitch: Series<Float32Array> = Series.empty(f32);
  wave: Series<Float32Array> = Series.empty(f32);
  spec: Series<Uint8Array> = Series.empty(u8);
  sgram: Series<Uint8Array> = Series.empty(u8);
  ready = false;
  /** Which song + settings the loaded arrays belong to. */
  loadedKey: string | null = null;
  status: VizStatus | null = null;

  now(): number {
    return songNow();
  }

  get running(): boolean {
    return this.ready && songPlaying();
  }

  get hint(): string {
    const s = this.status;
    if (!songLoaded()) return "Load a song to see the singer";
    if (s?.error) return s.error;
    if (s && !s.ready) {
      const pct = Math.round(s.progress * 100);
      return `Preparing the singer's visuals… ${pct ? `${pct}%` : "starting"} (once per song, under a minute)`;
    }
    return "Loading the singer's visuals…";
  }

  /** Take the arrays from GET /api/songs/<id>/viz. */
  load(buf: ArrayBuffer, key: string): void {
    const n = new DataView(buf).getUint32(0, true);
    const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
    let o = 4 + n;
    const arrays: Record<string, { data: Typed; width: number }> = {};
    for (const [name, dtype, shape] of head.arrays as [string, string, number[]][]) {
      const count = shape.reduce((a, b) => a * b, 1);
      const data = dtype === "|u1" ? new Uint8Array(buf, o, count) : new Float32Array(buf, o, count);
      arrays[name] = { data, width: shape[1] ?? 0 };
      o += data.byteLength;
    }
    const hop = (name: string) => Series.fixed(arrays[name].width, arrays[name].data as Float32Array, head.hop_rate, head.hop_t0);
    const frame = (name: string) => Series.fixed(arrays[name].width, arrays[name].data as Uint8Array, head.frame_rate, head.frame_t0);
    this.pitch = hop("pitch");
    this.wave = hop("wave");
    this.spec = frame("spectrum");
    this.sgram = frame("sgram");
    this.loadedKey = key;
    this.ready = true;
  }

  clear(): void {
    this.ready = false;
    this.loadedKey = null;
  }
}

export const mic = new LiveFeed();
export const singer = new SongFeed();
export const feeds = { mic, singer } as const;
