const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('farmer', {
  getState: () => ipcRenderer.invoke('farmer:get-state'),
  start: () => ipcRenderer.invoke('farmer:start'),
  stop: () => ipcRenderer.invoke('farmer:stop'),
  logout: () => ipcRenderer.invoke('farmer:logout'),
  resize: (height) => ipcRenderer.invoke('farmer:resize', height),
  minimize: () => ipcRenderer.invoke('farmer:minimize'),
  close: () => ipcRenderer.invoke('farmer:close'),
  setAutostart: (enabled) => ipcRenderer.invoke('farmer:set-autostart', enabled),
  onState: (callback) => ipcRenderer.on('farmer:state', (_event, state) => callback(state)),
  onLog: (callback) => ipcRenderer.on('farmer:log', (_event, line) => callback(line)),
});
