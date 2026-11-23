// Exposes a small, typed-on-the-other-side API to the React app (see src/api.ts).
const { contextBridge, ipcRenderer, webUtils } = require("electron");

const on = (channel) => (cb) => {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld("api", {
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (patch) => ipcRenderer.invoke("settings:set", patch),
  chooseRoot: () => ipcRenderer.invoke("settings:chooseRoot"),

  loadProject: () => ipcRenderer.invoke("project:load"),
  readConfig: () => ipcRenderer.invoke("config:read"),
  writeConfig: (text) => ipcRenderer.invoke("config:write", text),
  checkEnv: () => ipcRenderer.invoke("env:check"),

  runJob: (req) => ipcRenderer.invoke("job:run", req),
  cancelJob: () => ipcRenderer.invoke("job:cancel"),
  activeJob: () => ipcRenderer.invoke("job:active"),
  onJobStart: on("job:start"),
  onJobLog: on("job:log"),
  onJobExit: on("job:exit"),
  onJobEvent: on("job:event"),

  listPresets: () => ipcRenderer.invoke("presets:list"),
  savePreset: (preset) => ipcRenderer.invoke("presets:save", preset),
  deletePreset: (id) => ipcRenderer.invoke("presets:delete", id),

  planCreate: (items) => ipcRenderer.invoke("create:plan", items),
  checkCreate: (items) => ipcRenderer.invoke("create:check", items),
  runCreate: (items) => ipcRenderer.invoke("create:run", items),

  listAssets: (kind) => ipcRenderer.invoke("assets:list", kind),
  addAssets: (kind) => ipcRenderer.invoke("assets:add", kind),
  addAssetPaths: (kind, paths) => ipcRenderer.invoke("assets:addPaths", kind, paths),
  deleteAssets: (kind, files) => ipcRenderer.invoke("assets:deleteMany", kind, files),
  deleteAsset: (kind, file) => ipcRenderer.invoke("assets:delete", kind, file),
  renameAsset: (kind, file, name) => ipcRenderer.invoke("assets:rename", kind, file, name),
  assetPreview: (file) => ipcRenderer.invoke("assets:preview", file),
  openAssetDir: (kind) => ipcRenderer.invoke("assets:openDir", kind),
  // Drag & drop: File objects carry no path in a sandboxed renderer, so ask Electron.
  pathForFile: (file) => webUtils.getPathForFile(file),

  openPath: (p) => ipcRenderer.invoke("shell:open", p),
  reveal: (p) => ipcRenderer.invoke("shell:reveal", p),
});
