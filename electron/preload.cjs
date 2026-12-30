const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('farmer', {
  getState: () => ipcRenderer.invoke('farmer:get-state'),
  start: () => ipcRenderer.invoke('farmer:start'),
  stop: () => ipcRenderer.invoke('farmer:stop'),
  selectAccount: (id) => ipcRenderer.invoke('farmer:select-account', id),
  addAccount: () => ipcRenderer.invoke('farmer:add-account'),
  removeAccount: (id) => ipcRenderer.invoke('farmer:remove-account', id),
  resize: (height, width) => ipcRenderer.invoke('farmer:resize', height, width),
  minimize: () => ipcRenderer.invoke('farmer:minimize'),
  close: () => ipcRenderer.invoke('farmer:close'),
  installUpdate: () => ipcRenderer.invoke('farmer:install-update'),
  downloadUpdate: () => ipcRenderer.invoke('farmer:download-update'),
  checkUpdate: () => ipcRenderer.invoke('farmer:check-update'),
  setAutostart: (enabled) => ipcRenderer.invoke('farmer:set-autostart', enabled),
  setLanguage: (lang) => ipcRenderer.invoke('farmer:set-language', lang),
  setAccent: (accent) => ipcRenderer.invoke('farmer:set-accent', accent),
  setCompact: (enabled) => ipcRenderer.invoke('farmer:set-compact', enabled),
  onState: (callback) => ipcRenderer.on('farmer:state', (_event, state) => callback(state)),
  onLog: (callback) => ipcRenderer.on('farmer:log', (_event, line) => callback(line)),
});
