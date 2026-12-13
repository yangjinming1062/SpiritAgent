import type { App } from 'electron'

import type { MainIpc } from '../shared/ipc'

interface SystemIpcDeps {
  electron: { app: App }
  ipcMain: MainIpc
}

export function registerSystemIpc({ electron, ipcMain }: SystemIpcDeps): void {
  const { app } = electron

  ipcMain.handle('spiritagent:version', async () => ({
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    platform: process.platform
  }))
}
