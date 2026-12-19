import type { DeviceList, Reference, SongEntry } from "./types";

const bridge = window.singapp;
const port = bridge?.config.port ?? Number(new URLSearchParams(location.search).get("port") || 8765);
export const TOKEN = bridge?.config.token ?? "";
export const BASE = `http://127.0.0.1:${port}`;
export const WS_URL = `ws://127.0.0.1:${port}/ws${TOKEN ? `?token=${TOKEN}` : ""}`;

export class ApiError extends Error {}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (TOKEN) headers["x-singapp-token"] = TOKEN;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(BASE + path, { method, headers, body: payload });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const j = await res.json();
      detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
    } catch {
      /* not json */
    }
    throw new ApiError(detail || `HTTP ${res.status}`);
  }
  return res;
}

const request = async <T>(method: string, path: string, body?: unknown) => (await (await send(method, path, body)).json()) as T;

const post = <T = { ok: boolean }>(path: string, body?: unknown) => request<T>("POST", path, body ?? {});

export const api = {
  devices: () => request<DeviceList>("GET", "/api/devices"),
  rescanDevices: () => post<DeviceList>("/api/devices/rescan"),
  songs: () => request<SongEntry[]>("GET", "/api/songs"),
  reference: (id: string) => request<Reference>("GET", `/api/songs/${encodeURIComponent(id)}/reference`),
  /** The singer's whole-song visuals (binary, decoded by SongFeed.load). */
  songViz: async (id: string) => (await send("GET", `/api/songs/${encodeURIComponent(id)}/viz`)).arrayBuffer(),
  loadSong: (id: string) => post(`/api/songs/${encodeURIComponent(id)}/load`),
  deleteSong: (id: string) => request("DELETE", `/api/songs/${encodeURIComponent(id)}`),
  audioConfig: (cfg: Record<string, unknown>) => post("/api/audio/config", cfg),
  audioRestart: () => post("/api/audio/restart"),
  noise: (cfg: Record<string, unknown>) => post("/api/noise", cfg),
  calibrate: () => post("/api/noise/calibrate"),
  pitch: (cfg: Record<string, unknown>) => post("/api/pitch", cfg),
  view: (cfg: Record<string, unknown>) => post("/api/view", cfg),
  unload: () => post("/api/player/unload"),
  mix: (cfg: { mode?: string; volume?: number }) => post("/api/mix", cfg),
  transport: (action: string, position?: number) => post("/api/transport", { action, position }),
  separateUrl: (url: string) => post<{ ok: boolean; job: string }>("/api/separate", { url }),
  separatePath: (path: string) => post<{ ok: boolean; job: string }>("/api/separate", { path }),
  separateUpload: (file: File) => {
    const fd = new FormData();
    fd.append("file", file, file.name);
    return post<{ ok: boolean; job: string }>("/api/separate/upload", fd);
  },
  record: (action: "start" | "stop" | "toggle") => post<{ ok: boolean; path: string | null }>("/api/record", { action }),
  fx: (body: Record<string, unknown>) => post("/api/fx", body),
  fxPreset: (action: "load" | "save" | "rename" | "delete", name: string, new_name = "") => post("/api/fx/preset", { action, name, new_name }),
  fxAb: (action: "switch" | "copy") => post("/api/fx/ab", { action }),
  micTest: (action: "start" | "play" | "stop", which: "fx" | "raw" = "fx") => post("/api/mictest", { action, which }),
  visuals: (active: boolean) => post("/api/visuals", { active }),
};
