import crypto from 'node:crypto'

import type { IpcMainInvokeEvent } from 'electron'

import type { DesktopApiResult } from '@ipc/contracts'

import { ApiError } from '../../../shared/errors'

// 结构化错误跨 Electron 传递，渲染层按同一份状态码和重试时间恢复。
export function apiResult<Args extends unknown[], T>(
  handler: (event: IpcMainInvokeEvent, ...args: Args) => Promise<T>
) {
  return async (event: IpcMainInvokeEvent, ...args: Args): Promise<DesktopApiResult<T>> => {
    try {
      return { ok: true, value: await handler(event, ...args) }
    } catch (error) {
      if (error instanceof ApiError) {
        return { ok: false, status: error.status, error: error.business, retryAfterMs: error.retryAfterMs }
      }

      return {
        ok: false,
        status: null,
        error: {
          code: 'desktop_request_failed',
          message: error instanceof Error ? error.message : 'Request failed',
          details: null,
          request_id: crypto.randomUUID()
        }
      }
    }
  }
}
