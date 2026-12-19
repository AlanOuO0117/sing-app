// Narrow, typed bridge between the renderer and the Electron main process.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const config = ipcRenderer.sendSync("config:get");

contextBridge.exposeInMainWorld("singapp", {
  config,
  minimize: () => ipcRenderer.invoke("win:minimize"),
  hide: () => ipcRenderer.invoke("win:hide"),
  getShell: () => ipcRenderer.invoke("shell:get"),
  setShell: (patch) => ipcRenderer.invoke("shell:set", patch),
  restartBackend: () => ipcRenderer.invoke("backend:restart"),
  onVisible: (cb) => {
    const h = (_e, v) => cb(v);
    ipcRenderer.on("win:visible", h);
    return () => ipcRenderer.removeListener("win:visible", h);
  },
  onShellSettings: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on("shell:settings", h);
    return () => ipcRenderer.removeListener("shell:settings", h);
  },
  toggleMaximize: () => ipcRenderer.invoke("win:toggleMaximize"),
  quit: () => ipcRenderer.invoke("win:quit"),
  setAlwaysOnTop: (on) => ipcRenderer.invoke("win:setAlwaysOnTop", on),
  windowState: () => ipcRenderer.invoke("win:state"),
  reposition: (preset) => ipcRenderer.invoke("win:reposition", preset),
  setSize: (w, h) => ipcRenderer.invoke("win:setSize", w, h),
  showInFolder: (p) => ipcRenderer.invoke("shell:openPath", p),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
  onBackendReady: (cb) => {
    const h = (_e, ok) => cb(ok);
    ipcRenderer.on("backend:ready", h);
    return () => ipcRenderer.removeListener("backend:ready", h);
  },
  onBackendExit: (cb) => {
    const h = (_e, code) => cb(code);
    ipcRenderer.on("backend:exit", h);
    return () => ipcRenderer.removeListener("backend:exit", h);
  },
  onWindowState: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on("win:state", h);
    return () => ipcRenderer.removeListener("win:state", h);
  },
});
