import { contextBridge, ipcRenderer } from 'electron'

import { createAvatarOrbitBridge } from '../shared/ipc/bridge'

contextBridge.exposeInMainWorld('desktopAvatarOrbit', createAvatarOrbitBridge(ipcRenderer))
