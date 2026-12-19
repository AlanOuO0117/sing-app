// Electron main process: frameless dockable window, tray icon, start-with-Windows,
// global FX hotkey, and the Python backend lifecycle (restarted if it crashes).
const { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, nativeImage, screen, shell } = require("electron");
const { spawn, execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const PORT = Number(process.env.SINGAPP_PORT || 8765);
const EXTERNAL = process.env.SINGAPP_EXTERNAL_BACKEND === "1";
const TOKEN = EXTERNAL ? process.env.SINGAPP_TOKEN || "" : crypto.randomBytes(24).toString("hex");
const ROOT = path.resolve(__dirname, "..", "..");
const APP_DIR = path.resolve(__dirname, "..");
const BACKEND_DIR = process.env.SINGAPP_BACKEND_DIR || path.join(ROOT, "backend");
const DATA_DIR = path.join(ROOT, "data");
const DEV_URL = process.env.VITE_DEV_SERVER_URL;
const START_HIDDEN = process.argv.includes("--hidden");
const ASSETS = path.join(__dirname, "assets");

// Render WebGL/Canvas on the discrete GPU (RTX) rather than the iGPU.
app.commandLine.appendSwitch("force_high_performance_gpu");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-zero-copy");
if (process.platform === "win32") app.setAppUserModelId("Sing App");

let win = null;
let tray = null;
let osd = null;
let backend = null;
let quitting = false;

/* ------------------------------------------------------------------ shell settings (data/shell.json) */
const SHELL_PATH = path.join(DATA_DIR, "shell.json");
const SHELL_DEFAULTS = { startWithWindows: true, hotkey: "Control+Alt+F", closeHintShown: false };
let shellCfg = { ...SHELL_DEFAULTS };
try {
  shellCfg = { ...SHELL_DEFAULTS, ...JSON.parse(fs.readFileSync(SHELL_PATH, "utf8")) };
} catch {
  /* first run */
}
function saveShell() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SHELL_PATH, JSON.stringify(shellCfg, null, 2));
  } catch (e) {
    console.error("could not save shell settings", e);
  }
}

/** Register (or remove) the "start hidden in the tray when I log in" entry. */
function applyLoginItem() {
  if (process.platform !== "win32" && process.platform !== "darwin") return;
  app.setLoginItemSettings({
    openAtLogin: Boolean(shellCfg.startWithWindows),
    path: process.execPath,
    args: [APP_DIR, "--hidden"],
    name: "Sing App",
  });
}

/* ------------------------------------------------------------------ backend: start, crash restart */
let crashTimes = [];
let restarts = 0;
let gaveUp = false;
let logStream = null;
const CRASH_WINDOW_MS = 60000;
const MAX_CRASHES = 5;

function findPython() {
  const candidates = [
    process.env.SINGAPP_PYTHON,
    path.join(BACKEND_DIR, ".venv", "Scripts", "python.exe"),
    path.join(BACKEND_DIR, ".venv", "bin", "python"),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return process.platform === "win32" ? "python" : "python3";
}

function startBackend() {
  if (EXTERNAL) return;
  const python = findPython();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // first start truncates the log; restarts append so the crash stays readable
  if (!logStream) logStream = fs.createWriteStream(path.join(DATA_DIR, "backend.log"), { flags: "w" });
  else logStream.write(`\n---- restart ${restarts} at ${new Date().toISOString()} ----\n`);
  const child = spawn(python, ["server.py", "--port", String(PORT)], {
    cwd: BACKEND_DIR,
    env: { ...process.env, SINGAPP_TOKEN: TOKEN, SINGAPP_RESTARTS: String(restarts), PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
    windowsHide: true,
  });
  backend = child;
  const forward = (chunk) => {
    logStream.write(chunk);
    process.stdout.write(`[backend] ${chunk}`);
  };
  child.stdout.on("data", forward);
  child.stderr.on("data", forward);
  child.on("exit", (code) => {
    if (backend === child) backend = null;
    if (quitting) return;
    if (win) win.webContents.send("backend:exit", code);
    scheduleRestart(code);
  });
  child.on("error", (err) => {
    forward(`failed to start ${python}: ${err.message}\n`);
    if (win) win.webContents.send("backend:exit", -1);
  });
}

function scheduleRestart(code) {
  const now = Date.now();
  crashTimes = crashTimes.filter((t) => now - t < CRASH_WINDOW_MS).concat(now);
  if (crashTimes.length >= MAX_CRASHES) {
    gaveUp = true;
    setTrayStatus({ problem: `Audio engine keeps crashing (code ${code}). See data/backend.log` });
    return;
  }
  setTimeout(async () => {
    if (quitting || backend) return;
    restarts++;
    startBackend();
    await afterBackendStart();
  }, 1500);
}

async function afterBackendStart() {
  const ok = await waitForHealth(60000);
  if (win) win.webContents.send("backend:ready", ok);
  if (ok) {
    gaveUp = false;
    postVisuals();
    pollTray();
  }
}

function restartBackendNow() {
  crashTimes = [];
  gaveUp = false;
  if (backend) {
    stopBackend(); // the exit handler schedules the restart
  } else {
    restarts++;
    startBackend();
    afterBackendStart();
  }
}

function stopBackend() {
  if (!backend) return;
  const pid = backend.pid;
  if (process.platform === "win32") execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {});
  else process.kill(pid, "SIGTERM");
}

/* ------------------------------------------------------------------ backend HTTP (tray, hotkey) */
function backendRequest(method, p, body) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { "x-singapp-token": TOKEN };
    if (data) {
      headers["content-type"] = "application/json";
      headers["content-length"] = data.length;
    }
    const req = http.request({ host: "127.0.0.1", port: PORT, path: p, method, headers, timeout: 3000 }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (buf += c));
      res.on("end", () => {
        try {
          resolve(res.statusCode === 200 ? JSON.parse(buf) : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => req.destroy());
    if (data) req.write(data);
    req.end();
  });
}

function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryOnce = () => {
      const req = http.get({ host: "127.0.0.1", port: PORT, path: "/api/health", timeout: 1000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve(true);
        else retry();
      });
      req.on("error", retry);
      req.on("timeout", () => req.destroy());
    };
    const retry = () => (Date.now() > deadline ? resolve(false) : setTimeout(tryOnce, 250));
    tryOnce();
  });
}

/* ------------------------------------------------------------------ window */
function isShown() {
  return Boolean(win && win.isVisible() && !win.isMinimized());
}

/** Pause the pitch / spectrum analysis while nobody can see it: effects keep running. */
function postVisuals() {
  backendRequest("POST", "/api/visuals", { active: isShown() });
}

function onVisibility() {
  if (!win) return;
  const shown = isShown();
  win.webContents.setBackgroundThrottling(!shown);
  win.webContents.send("win:visible", shown);
  postVisuals();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 560,
    minHeight: 150,
    frame: false,
    backgroundColor: "#0A0A0C",
    show: false,
    title: "Sing App",
    icon: path.join(ASSETS, process.platform === "win32" ? "app.ico" : "app.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.once("ready-to-show", () => {
    if (!START_HIDDEN) win.show();
    else onVisibility();
  });
  win.on("maximize", () => win.webContents.send("win:state", windowState()));
  win.on("unmaximize", () => win.webContents.send("win:state", windowState()));
  for (const ev of ["show", "hide", "minimize", "restore"]) win.on(ev, onVisibility);
  // The close (X) button hides to the tray: effects and the Discord send keep running.
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    hideToTray();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  if (DEV_URL) win.loadURL(DEV_URL);
  else win.loadFile(path.join(__dirname, "..", "dist", "index.html"));
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function hideToTray() {
  if (!win) return;
  win.hide();
  if (!shellCfg.closeHintShown && tray) {
    shellCfg.closeHintShown = true;
    saveShell();
    tray.displayBalloon({
      iconType: "info",
      title: "Sing App is still running",
      content: "Your effects and the Discord send keep working. Open it again from the hidden-icons area (^) of the taskbar. Right-click the icon → Quit to close it completely.",
    });
  }
}

function quitApp() {
  quitting = true;
  app.quit();
}

function windowState() {
  return {
    alwaysOnTop: win ? win.isAlwaysOnTop() : false,
    maximized: win ? win.isMaximized() : false,
  };
}

function reposition(preset) {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  const display = screen.getDisplayMatching(win.getBounds());
  const wa = display.workArea;
  const b = win.getBounds();
  const w = Math.min(b.width, wa.width);
  const h = Math.min(b.height, wa.height);
  const stripH = Math.min(h, 260);
  const map = {
    "dock-top": { x: wa.x, y: wa.y, width: wa.width, height: stripH },
    "dock-bottom": { x: wa.x, y: wa.y + wa.height - stripH, width: wa.width, height: stripH },
    "dock-left": { x: wa.x, y: wa.y, width: Math.min(w, Math.round(wa.width / 2)), height: wa.height },
    "dock-right": { x: wa.x + wa.width - Math.min(w, Math.round(wa.width / 2)), y: wa.y, width: Math.min(w, Math.round(wa.width / 2)), height: wa.height },
    "top-left": { x: wa.x, y: wa.y, width: w, height: h },
    "top-right": { x: wa.x + wa.width - w, y: wa.y, width: w, height: h },
    "bottom-left": { x: wa.x, y: wa.y + wa.height - h, width: w, height: h },
    "bottom-right": { x: wa.x + wa.width - w, y: wa.y + wa.height - h, width: w, height: h },
    center: { x: Math.round(wa.x + (wa.width - w) / 2), y: Math.round(wa.y + (wa.height - h) / 2), width: w, height: h },
  };
  if (preset === "fill") win.maximize();
  else if (map[preset]) win.setBounds(map[preset], true);
}

/* ------------------------------------------------------------------ on-screen display (hotkey feedback) */
let osdTimer = null;
function showOsd(text, on) {
  const html = `<!doctype html><html><body style="margin:0;background:transparent;font:600 15px 'Segoe UI',sans-serif;overflow:hidden">
<div style="margin:6px;padding:10px 18px;border-radius:10px;background:rgba(17,17,20,.94);border:1px solid ${on ? "#ee9a35" : "#55555f"};color:${on ? "#ee9a35" : "#c9c9d1"};text-align:center">${text}</div></body></html>`;
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 240;
  const h = 64;
  if (!osd || osd.isDestroyed()) {
    osd = new BrowserWindow({
      width: w,
      height: h,
      x: Math.round(wa.x + (wa.width - w) / 2),
      y: wa.y + wa.height - h - 40,
      frame: false,
      transparent: true,
      resizable: false,
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      webPreferences: { sandbox: true, contextIsolation: true },
    });
    osd.setIgnoreMouseEvents(true);
    osd.setAlwaysOnTop(true, "screen-saver");
  }
  osd.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)).then(() => osd && !osd.isDestroyed() && osd.showInactive());
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd && !osd.isDestroyed() && osd.hide(), 1300);
}

/* ------------------------------------------------------------------ hotkey */
let hotkeyError = null;
function registerHotkey() {
  globalShortcut.unregisterAll();
  hotkeyError = null;
  const key = shellCfg.hotkey;
  if (!key) return;
  try {
    const ok = globalShortcut.register(key, toggleFxFromAnywhere);
    if (!ok) hotkeyError = `${key} is already used by another app`;
  } catch (e) {
    hotkeyError = `${key} is not a valid shortcut`;
  }
}

async function toggleFxFromAnywhere() {
  const r = await backendRequest("POST", "/api/fx", { toggle_bypass: true });
  if (!r) {
    showOsd("Sing App: audio engine not running", false);
    return;
  }
  const sum = await pollTray();
  if (sum) showOsd(sum.bypass ? "Effects bypassed" : "Effects on", !sum.bypass);
}

/* ------------------------------------------------------------------ tray */
const ICONS = {};
function trayIcon(kind) {
  if (!ICONS[kind]) ICONS[kind] = nativeImage.createFromPath(path.join(ASSETS, `tray-${kind}.png`));
  return ICONS[kind];
}

let lastSummary = null;
let trayKey = "";

function setTrayStatus(sum) {
  if (!tray) return;
  const problem = gaveUp ? sum.problem || "Audio engine stopped" : sum.problem;
  const kind = problem ? "problem" : sum.bypass ? "bypass" : "on";
  const lines = ["Sing App"];
  if (problem) lines.push(`⚠ ${problem}`);
  else {
    lines.push(sum.bypass ? "Effects: bypassed" : `Effects: on · ${sum.preset ?? "custom"}${sum.modified ? " (edited)" : ""}`);
    lines.push(`Discord send: ${sum.discord_send ? "on" : "off"}`);
  }
  if (hotkeyError) lines.push(`Shortcut: ${hotkeyError}`);
  const tip = lines.join("\n").slice(0, 127);
  const key = JSON.stringify({ kind, tip, sum, gaveUp, sw: shellCfg.startWithWindows });
  if (key === trayKey) return;
  trayKey = key;
  tray.setImage(trayIcon(kind));
  tray.setToolTip(tip);
  tray.setContextMenu(buildTrayMenu(sum));
}

function buildTrayMenu(sum) {
  const online = Boolean(sum && sum.presets);
  const presets = online ? sum.presets : [];
  const fx = (body) => backendRequest("POST", "/api/fx", body).then(pollTray);
  return Menu.buildFromTemplate([
    { label: "Open Sing App", click: showWindow },
    { type: "separator" },
    { label: "Effects on", type: "checkbox", checked: online && !sum.bypass, enabled: online, click: () => fx({ toggle_bypass: true }) },
    {
      label: "Preset",
      enabled: online,
      submenu: presets.length
        ? presets.map((name) => ({
            label: name,
            type: "radio",
            checked: sum.preset === name,
            click: () => backendRequest("POST", "/api/fx/preset", { action: "load", name }).then(pollTray),
          }))
        : [{ label: "(none)", enabled: false }],
    },
    { label: "Send to Discord", type: "checkbox", checked: online && sum.discord_send, enabled: online, click: () => fx({ discord: { toggle_send: true } }) },
    { type: "separator" },
    {
      label: "Start with Windows",
      type: "checkbox",
      checked: Boolean(shellCfg.startWithWindows),
      click: (item) => {
        shellCfg.startWithWindows = item.checked;
        saveShell();
        applyLoginItem();
        if (win) win.webContents.send("shell:settings", shellPublic());
      },
    },
    ...(gaveUp || !online ? [{ label: "Restart audio engine", click: restartBackendNow }] : []),
    { label: "Quit Sing App", click: quitApp },
  ]);
}

async function pollTray() {
  const sum = await backendRequest("GET", "/api/fx/summary");
  if (sum) lastSummary = sum;
  setTrayStatus(sum || { problem: gaveUp ? null : "Audio engine starting…", bypass: false });
  return sum;
}

function createTray() {
  tray = new Tray(trayIcon("on"));
  tray.setToolTip("Sing App");
  tray.on("click", showWindow);
  tray.on("double-click", showWindow);
  setTrayStatus({ problem: "Audio engine starting…", bypass: false });
  setInterval(pollTray, 2000);
}

/* ------------------------------------------------------------------ IPC */
function shellPublic() {
  return { startWithWindows: Boolean(shellCfg.startWithWindows), hotkey: shellCfg.hotkey, hotkeyError, restarts };
}

ipcMain.on("config:get", (e) => {
  e.returnValue = { port: PORT, token: TOKEN, platform: process.platform };
});
ipcMain.handle("win:minimize", () => win && win.minimize());
ipcMain.handle("win:hide", () => hideToTray());
ipcMain.handle("win:toggleMaximize", () => {
  if (!win) return windowState();
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  return windowState();
});
ipcMain.handle("win:quit", () => quitApp());
ipcMain.handle("win:setAlwaysOnTop", (_e, on) => {
  if (win) win.setAlwaysOnTop(Boolean(on), "floating");
  return windowState();
});
ipcMain.handle("win:state", () => windowState());
ipcMain.handle("win:reposition", (_e, preset) => {
  reposition(String(preset));
  return windowState();
});
ipcMain.handle("win:setSize", (_e, width, height) => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const w = Math.min(Math.max(560, Math.round(width || b.width)), wa.width);
  const h = Math.min(Math.max(150, Math.round(height || b.height)), wa.height);
  win.setBounds({ x: Math.min(b.x, wa.x + wa.width - w), y: Math.min(b.y, wa.y + wa.height - h), width: w, height: h }, true);
});
ipcMain.handle("shell:openPath", (_e, p) => shell.showItemInFolder(String(p)));
ipcMain.handle("shell:get", () => shellPublic());
ipcMain.handle("shell:set", (_e, patch) => {
  if (patch && typeof patch.startWithWindows === "boolean") {
    shellCfg.startWithWindows = patch.startWithWindows;
    applyLoginItem();
  }
  if (patch && typeof patch.hotkey === "string") {
    shellCfg.hotkey = patch.hotkey;
    registerHotkey();
  }
  saveShell();
  trayKey = "";
  pollTray();
  return shellPublic();
});
ipcMain.handle("backend:restart", () => restartBackendNow());

/* ------------------------------------------------------------------ app lifecycle */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    // a second launch (desktop shortcut, Sing App.cmd) opens the running app,
    // except the login entry, which must not pop the window open
    if (!argv.includes("--hidden")) showWindow();
  });
  app.whenReady().then(async () => {
    applyLoginItem();
    startBackend();
    createTray();
    createWindow();
    registerHotkey();
    await afterBackendStart();
  });
  app.on("before-quit", () => {
    quitting = true;
    globalShortcut.unregisterAll();
    stopBackend();
  });
  // closing the window only hides it; the tray's Quit ends the app
  app.on("window-all-closed", () => {
    if (quitting) app.quit();
  });
}
