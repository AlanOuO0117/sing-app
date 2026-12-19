/* ------------------------------------------------------------------ backend socket
 * One WebSocket carries everything live: binary analysis frames of my microphone
 * (decoded into the mic feed) and JSON messages (state, transport, meters, toasts).
 */
import { WS_URL } from "./api";
import { mic } from "./feeds";
import { meters, store, visuals } from "./store";
import type { BackendState } from "./types";

const PROTOCOL_VERSION = 2;

function onFrame(buf: ArrayBuffer): void {
  if (visuals.paused) return;
  const dv = new DataView(buf);
  if (dv.getUint16(0, true) !== PROTOCOL_VERSION) return;
  if (dv.getUint16(2, true) !== 0) return; // only the microphone is streamed live
  mic.ingest(buf, dv);
}

function onMessage(msg: { type: string; [k: string]: unknown }): void {
  switch (msg.type) {
    case "meters":
      Object.assign(meters, { in_peak: msg.in_peak, in_rms: msg.in_rms, out_peak: msg.out_peak, clip: msg.clip, at: performance.now() });
      break;
    case "state": {
      const st = msg.state as BackendState;
      const p = st.player;
      store.set({ state: st, transport: { position: p.position, duration: p.duration, playing: p.playing }, transportAt: performance.now() });
      break;
    }
    case "transport":
      store.set({
        transport: { position: msg.position as number, duration: msg.duration as number, playing: msg.playing as boolean },
        transportAt: performance.now(),
      });
      break;
    case "toast":
      store.toast(msg.level === "error" ? "error" : "info", msg.message as string);
      break;
  }
}

let retry = 400;
let started = false;

function connect(): void {
  const ws = new WebSocket(WS_URL);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    retry = 400;
    store.set({ connected: true });
  };
  ws.onmessage = (ev) => (typeof ev.data === "string" ? onMessage(JSON.parse(ev.data)) : onFrame(ev.data as ArrayBuffer));
  ws.onclose = () => {
    store.set({ connected: false });
    setTimeout(connect, retry);
    retry = Math.min(3000, retry * 1.6);
  };
  ws.onerror = () => ws.close();
}

export function startSocket(): void {
  if (started) return;
  started = true;
  connect();
}
