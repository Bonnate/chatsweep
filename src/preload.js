const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('chatSweep', {
  scan: options => ipcRenderer.invoke('sweep:scan', options),
  clean: (ids, excludeImages = [], permanent = false) => ipcRenderer.invoke('sweep:clean', { ids, excludeImages, permanent }),
  onProgress: callback => { ipcRenderer.on('sweep:progress', (_event, data) => callback(data)) },
  ready: () => process.argv.includes('--sweep-capture') ? ipcRenderer.invoke('sweep:capture') : undefined
})
