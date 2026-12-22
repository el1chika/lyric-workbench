'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('lyricDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  getInfo: () => ipcRenderer.invoke('desktop:info'),
  openDataDir: () => ipcRenderer.invoke('desktop:open-data-dir'),
  migrateDb: () => ipcRenderer.invoke('desktop:migrate-db'),
}))
