const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('chatSweep', {
  scan: (days, keep) => ipcRenderer.invoke('sweep:scan', { days, keep }),
  clean: (ids, excludeImages = []) => ipcRenderer.invoke('sweep:clean', { ids, excludeImages }),
  onProgress: callback => { ipcRenderer.on('sweep:progress', (_event, data) => callback(data)) },
  ready: () => process.argv.includes('--sweep-capture') ? ipcRenderer.invoke('sweep:capture') : undefined
})
