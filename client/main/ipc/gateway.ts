import type { WebContents } from 'electron'

import type { DesktopGateway } from '../backend/gateway'
import type { MainIpc } from '../shared/ipc'

export function registerGatewayIpc({
  ipcMain,
  gateway,
  isPresenceSender
}: {
  ipcMain: MainIpc
  gateway: DesktopGateway
  isPresenceSender: (sender: WebContents) => boolean
}): void {
  ipcMain.handle('spiritagent:gateway:get-state', (_event, authSessionId) => gateway.getState(authSessionId))
  ipcMain.handle('spiritagent:gateway:presence', (event, request) => {
    if (!isPresenceSender(event.sender) || typeof request?.authSessionId !== 'string') {
      throw new Error('Desktop presence sender is not authorized')
    }

    return gateway.presence(request.authSessionId, request.signal)
  })
}
