const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pevaNative', {
  platform: process.platform,
  castList: () => ipcRenderer.invoke('cast:list'),
  castPlay: (id, url, title, live, start) => ipcRenderer.invoke('cast:play', { id, url, title, live, start }),
  castStop: (id) => ipcRenderer.invoke('cast:stop', id),
});
