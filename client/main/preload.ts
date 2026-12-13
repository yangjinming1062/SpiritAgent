import { contextBridge, ipcRenderer, webUtils } from 'electron'

import { createDesktopBridge } from '../shared/ipc/bridge'

function droppedPaths(files: File[]) {
  const paths = files.map(file => webUtils.getPathForFile(file))

  if (!paths.length || paths.some(path => !path)) {
    throw new Error('Cannot resolve dropped files')
  }

  return paths
}

contextBridge.exposeInMainWorld('spiritagent', createDesktopBridge(ipcRenderer, process.platform, droppedPaths))
