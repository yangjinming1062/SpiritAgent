import type { IpcMainInvokeEvent, WebContents } from 'electron'

import type { IpcChannel, IpcInvokeContract } from '@ipc/contracts'

// 只登记精灵、主界面和可交互桌面。辅助窗口不能接收业务广播。
export const rendererDocuments = new WeakMap<WebContents, string>()

type Result<C extends IpcChannel> = Awaited<ReturnType<IpcInvokeContract[C]>>

// 主进程和预加载共用通道签名。仍须在处理函数中核对发送窗口与外部数据。
export interface MainIpc {
  handle<C extends IpcChannel>(
    channel: C,
    handler: (event: IpcMainInvokeEvent, ...args: Parameters<IpcInvokeContract[C]>) => Result<C> | Promise<Result<C>>
  ): void
  removeHandler(channel: IpcChannel): void
}

// 临时窗口随宿主反复创建，注销仅移除本次实际注册的通道。
export function scopedHandlers(ipcMain: MainIpc) {
  const channels: IpcChannel[] = []

  function dispose() {
    for (const channel of channels.splice(0)) {
      ipcMain.removeHandler(channel)
    }
  }

  const handle: MainIpc['handle'] = (channel, handler) => {
    try {
      ipcMain.handle(channel, handler)
      channels.push(channel)
    } catch (error) {
      dispose()
      throw error
    }
  }

  return { handle, dispose }
}
