import { app, net, powerMonitor, type WebContents } from 'electron'

import type { VoiceConnectionRequest } from '@ipc/contracts'

import { MAX_BUFFERED_BYTES, validAudioBytes } from '../../../shared/realtime-pcm'
import { isResourceId } from '../../../shared/resource-id'
import type { DesktopGateway } from '../backend/gateway'
import type { MainIpc } from '../shared/ipc'
import { broadcastToRenderers, sendToSender } from '../shared/utils'

interface OwnedCall extends VoiceConnectionRequest {
  owner: WebContents
  socket?: Electron.WebSocket
  timer: ReturnType<typeof setInterval>
  reject: (error: Error) => void
  dispose: () => void
}

/** 票据不离开主进程，音频只交给拨号的文档。 */
export function registerVoiceCallIpc({
  ipcMain,
  gateway,
  isSender
}: {
  ipcMain: MainIpc
  gateway: DesktopGateway
  isSender: (sender: WebContents) => boolean
}): void {
  let active: OwnedCall | null = null

  function close(failed = false): void {
    const call = active

    if (!call) {
      return
    }

    active = null
    clearInterval(call.timer)
    call.owner.removeListener('destroyed', call.dispose)
    call.owner.removeListener('render-process-gone', call.dispose)
    call.owner.removeListener('did-navigate', call.dispose)
    call.reject(new Error('Voice connection closed'))
    call.socket?.close(1000)
    sendToSender(call.owner, 'spiritagent:voice:event', { kind: 'closed', callKey: call.callKey, failed })
    broadcastToRenderers('spiritagent:voice:event', { kind: 'busy', busy: false })
  }

  function current(call: OwnedCall): boolean {
    if (call !== active) {
      return false
    }

    if (!call.owner.isDestroyed() && gateway.matchesAuth(call.authSessionId)) {
      return true
    }

    close()

    return false
  }

  ipcMain.handle('spiritagent:voice:busy', () => active !== null)
  ipcMain.handle('spiritagent:voice:connect', async (event, request) => {
    const owner = event.sender

    if (
      !isSender(owner) ||
      event.senderFrame !== owner.mainFrame ||
      typeof request?.authSessionId !== 'string' ||
      !gateway.matchesAuth(request.authSessionId) ||
      !isResourceId(request.sessionId) ||
      typeof request.callKey !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(request.callKey)
    ) {
      throw new Error('Voice connection is not authorized')
    }

    if (active) {
      throw new Error('A voice call is already active')
    }

    return new Promise<void>((resolve, reject) => {
      const started = Date.now()

      const call: OwnedCall = {
        ...request,
        owner,
        reject,
        dispose: () => {
          if (active === call) {
            close()
          }
        },
        timer: setInterval(() => {
          if (current(call) && (!call.socket || !call.socket.readyState) && Date.now() - started > 15000) {
            close(true)
          }
        }, 1000)
      }

      active = call
      owner.once('destroyed', call.dispose)
      owner.once('render-process-gone', call.dispose)
      owner.once('did-navigate', call.dispose)
      broadcastToRenderers('spiritagent:voice:event', { kind: 'busy', busy: true })

      void gateway
        .realtimeUrl(request.authSessionId, request.sessionId)
        .then(url => {
          if (!current(call)) {
            return
          }

          const socket = new net.WebSocket(url)
          call.socket = socket
          socket.binaryType = 'arraybuffer'
          socket.addEventListener('open', () => {
            if (current(call)) {
              resolve()
            }
          })
          socket.addEventListener('error', () => {
            if (active === call) {
              close(true)
            }
          })
          socket.addEventListener('close', call.dispose)
          socket.addEventListener('message', event => {
            if (!current(call)) {
              return
            }

            const data = 'data' in event ? event.data : null

            if (
              !(typeof data === 'string' && data.length > 0 && data.length <= 65536) &&
              !(data instanceof ArrayBuffer && validAudioBytes(data.byteLength))
            ) {
              close(true)

              return
            }

            sendToSender(owner, 'spiritagent:voice:event', {
              kind: 'message',
              callKey: call.callKey,
              data: typeof data === 'string' ? data : new Uint8Array(data)
            })
          })
        })
        .catch(error => {
          if (active === call) {
            reject(error)
            close(true)
          }
        })
    })
  })
  ipcMain.handle('spiritagent:voice:send', (event, callKey, data) => {
    const call = active

    if (
      !call ||
      call.owner !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      call.callKey !== callKey ||
      !current(call)
    ) {
      throw new Error('Voice owner changed')
    }

    const socket = call.socket

    if (
      !socket ||
      socket.readyState !== 1 ||
      (typeof data === 'string'
        ? !data.length || data.length > 4096
        : !(data instanceof Uint8Array) || !validAudioBytes(data.length)) ||
      socket.bufferedAmount + (typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength) >
        MAX_BUFFERED_BYTES
    ) {
      close(true)
      throw new Error('Voice transport unavailable or overloaded')
    }

    try {
      socket.send(data)
    } catch (error) {
      close(true)
      throw error
    }
  })
  ipcMain.handle('spiritagent:voice:close', (event, callKey) => {
    if (
      isSender(event.sender) &&
      event.senderFrame === event.sender.mainFrame &&
      active?.owner === event.sender &&
      active.callKey === callKey
    ) {
      close()
    }
  })
  powerMonitor.on('lock-screen', () => close())
  powerMonitor.on('suspend', () => close())
  app.on('before-quit', () => close())
}
