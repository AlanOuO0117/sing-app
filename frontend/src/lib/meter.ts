/* ------------------------------------------------------------------ level meters
 * One scale and one set of ballistics for every level meter (Vocal FX In / Out bars,
 * the waveform panel's meter): -60..0 dBFS, green up to -18, yellow to -6, red above
 * (the colours live in styles.css .fx-meter and in METER_ZONES for canvases).
 */
export const METER_MIN = -60;

/** Position of a level on the meter, 0 (silence) .. 1 (0 dBFS). */
export const meterFrac = (db: number) => Math.min(1, Math.max(0, (db - METER_MIN) / -METER_MIN));

/** Canvas colours: [from, to (meter fraction), track colour, lit colour]. */
export const METER_ZONES: [number, number, string, string][] = [
  [0, 0.7, "#1c2a1f", "#4fc46f"],
  [0.7, 0.9, "#2b2812", "#e7c547"],
  [0.9, 1, "#301616", "#ff6464"],
];

const FALL_DB_PER_S = 60;
const HOLD_MS = 1500;

/** Peak meter: jumps up at once, falls back at 60 dB/s; the hold line keeps the
 * highest peak for 1.5 s. Feed it a peak level (dBFS) every animation frame. */
export class PeakMeter {
  shown = -120;
  hold = -120;
  private holdAt = 0;
  private last = 0;

  update(peakDb: number): void {
    const now = performance.now();
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    this.shown = Math.max(peakDb, this.shown - FALL_DB_PER_S * dt);
    if (peakDb >= this.hold || now - this.holdAt > HOLD_MS) {
      this.hold = peakDb;
      this.holdAt = now;
    }
  }
}

/** Peak level as text; "—" for silence. */
export const fmtLevel = (db: number) => (db <= -90 ? "—" : `${Math.round(db)} dB`);
