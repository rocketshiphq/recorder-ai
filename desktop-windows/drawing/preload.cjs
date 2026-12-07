const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reelDrawing', Object.freeze({
  restore(callback) { ipcRenderer.once('reel-drawing:restore', (_event, strokes) => callback(strokes)); },
  update(change) { ipcRenderer.send('reel-drawing:change', change); },
  done() { ipcRenderer.send('reel-drawing:done'); },
}));
