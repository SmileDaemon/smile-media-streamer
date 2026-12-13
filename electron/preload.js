'use strict';
// Exposes a small, fixed set of desktop features to the page. Nothing else from Node/Electron is reachable.
const { contextBridge, ipcRenderer } = require('electron');
const on = (channel, cb) => ipcRenderer.on(channel, (_e, data) => cb(data));

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  // library window
  ready: () => ipcRenderer.send('renderer-ready'),
  pickFolders: () => ipcRenderer.invoke('pick-folder'),
  pickFfmpeg: () => ipcRenderer.invoke('pick-file', 'ffmpeg'),
  pickVlc: () => ipcRenderer.invoke('pick-file', 'vlc'),
  // import (lib/importer.js): pick videos, and the real path of a file dropped on the window (copied, not uploaded)
  pickImportFiles: () => ipcRenderer.invoke('pick-file', 'import'),
  pathOf: file => { try { return require('electron').webUtils.getPathForFile(file) || ''; } catch { return ''; } },
  openVideoFile: () => ipcRenderer.invoke('pick-file', 'video'),
  showInFolder: filePath => ipcRenderer.invoke('show-in-folder', filePath),
  onSystemLock: cb => on('system-lock', cb),
  installUpdate: info => ipcRenderer.invoke('install-update', info),
  onOpenVideo: cb => on('open-video', cb),
  playerState: s => ipcRenderer.send('player-state', s),
  onMediaCommand: cb => on('media-command', cb),
  openMini: data => ipcRenderer.invoke('mini-open', data),
  closeMini: () => ipcRenderer.send('mini-shut'),
  onMiniExpand: cb => on('mini-expand', cb),
  // VLC playing inside the window (drawn by a native child window placed over the player area)
  vlc: {
    open: opts => ipcRenderer.invoke('vlc-open', opts),
    cmd: (command, val) => ipcRenderer.invoke('vlc-cmd', command, val),
    status: () => ipcRenderer.invoke('vlc-status'),
    bounds: rect => ipcRenderer.send('vlc-bounds', rect),
    close: () => ipcRenderer.send('vlc-close'),
    onExit: cb => on('vlc-exit', cb),
  },
  // mini player window
  onMiniInit: cb => on('mini-init', cb),
  miniExpand: data => ipcRenderer.send('mini-expand', data),
  miniClose: () => ipcRenderer.send('mini-close'),
});
