import { captureAuthScope } from '@/shared/lib/authed-api'
import { ipcErrorStatus } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { visualSurface } from '@/shared/store/surfaces'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { ApiError } from '../../../../../shared/errors'
import { isRecord } from '../../../../../shared/is-record'

import type { VisualReceiptBody } from './api'
import { visualsApi } from './api'
import { refreshVisualPresentation } from './library'
import {
  $performance,
  interruptPerformance,
  type PerformancePorts,
  performanceSettled,
  performanceStarted
} from './performance-scheduler'
import { $visualPlayback, $visualsPresentation, playClients, receiptKinds, receiptQueues } from './state'
import { commandTargetsSurface, type VisualTargetSurface } from './types'

export function visualPerformancePorts(surface: VisualTargetSurface): Omit<PerformancePorts, 'valid'> {
  const scope = captureAuthScope()

  return {
    accepts: command => commandTargetsSurface(command, surface),
    dispatch: async request => {
      if (!scope?.()) {
        throw new Error('Performance account changed')
      }

      const command = await visualsApi.playVisual(request.visualId, request.visualVersion, {
        origin: request.source === 'life' ? 'life' : 'user',
        life_revision: request.source === 'life' ? (request.intentRevision ?? undefined) : undefined
      })

      if (scope()) {
        await refreshVisualPresentation()
      }

      return command
    },
    cancel: async (command, reason) => {
      if (!scope?.() || !commandTargetsSurface(command, surface)) {
        return
      }

      const clientId = playClients.get(command.play_id) ?? crypto.randomUUID()

      if (!playClients.has(command.play_id)) {
        if (visualSurface() !== surface) {
          return
        }

        const result = await visualsApi.claimPlay(command.play_id, { client_id: clientId, target_surface: surface })

        if (!scope() || !result.claimed) {
          return
        }

        playClients.set(command.play_id, clientId)
      }

      await sendVisualReceipt(command.play_id, {
        status: 'interrupted',
        receipt_kind: receiptKinds.get(command.play_id) ?? command.media_kind,
        error: reason
      })
    },
    restore: async () => {
      if (scope?.()) {
        await refreshVisualPresentation()
      }
    }
  }
}

/**
 * 成品库与制作区一起刷新。并发调用合并为排队中的一次读取（后到的筛选生效），
 * 无参刷新沿用上次筛选；执行中的旧筛选结果不回写。
 */
export async function claimVisualPlay(
  playId: string,
  clientId: string,
  surface: VisualTargetSurface
): Promise<boolean> {
  const scope = captureAuthScope()

  try {
    const result = await visualsApi.claimPlay(playId, { client_id: clientId, target_surface: surface })

    if (!scope?.()) {
      return false
    }

    if (result.claimed) {
      playClients.set(playId, clientId)
    } else {
      performanceSettled(playId)
    }

    return result.claimed
  } catch (error) {
    if (scope?.()) {
      performanceSettled(playId)
    }

    throw error
  }
}

export async function sendVisualReceipt(playId: string, body: Omit<VisualReceiptBody, 'client_id'>): Promise<void> {
  const scope = captureAuthScope()
  const command = $performance.get().command

  if (scope?.() && body.status === 'started') {
    receiptKinds.set(playId, body.receipt_kind)
    performanceStarted(playId)
  }

  const previous = receiptQueues.get(playId) ?? Promise.resolve()

  const request = previous
    .catch(() => undefined)
    .then(async () => {
      const clientId = playClients.get(playId)

      if (!scope?.() || !clientId) {
        return
      }

      let terminal = body.status !== 'started'

      try {
        await visualsApi.receiptPlay(playId, { ...body, client_id: clientId })

        // 持续媒体只结算本次切换，之后由基础舞台继续播放。
        if (body.status === 'started' && command?.play_id === playId && command.loop && scope()) {
          await visualsApi.receiptPlay(playId, {
            status: 'finished',
            receipt_kind: body.receipt_kind,
            client_id: clientId
          })
          terminal = true
        }
      } catch (error) {
        if (scope() && body.status === 'started') {
          interruptPerformance(playId, 'Playback acknowledgment failed')
        }

        throw error
      } finally {
        if (scope() && terminal) {
          playClients.delete(playId)
          receiptKinds.delete(playId)
          performanceSettled(playId, body.status === 'failed')
        }
      }
    })
    .finally(() => {
      if (receiptQueues.get(playId) === request) {
        receiptQueues.delete(playId)
      }
    })

  receiptQueues.set(playId, request)

  return request
}

export function staticPresentationKey(
  target: Pick<ApiSchemas['StageReceipt'], 'request_id' | 'presentation_epoch' | 'state_revision'>
): string {
  return `static:${target.request_id}:${target.presentation_epoch}:${target.state_revision}`
}

let localFrameQueue = Promise.resolve()

export function reportLocalFrame(
  frame: Omit<ApiSchemas['LocalVisualReceipt'], 'state_revision'>,
  isCurrent: () => boolean
): Promise<void> {
  const scope = captureAuthScope()

  const report = async (): Promise<void> => {
    for (let retry = 0; retry < 2; retry += 1) {
      const projection = $visualsPresentation.get()

      if (
        !scope?.() ||
        !isCurrent() ||
        visualSurface() !== frame.target_surface ||
        projection?.presentation_epoch !== frame.presentation_epoch
      ) {
        return
      }

      try {
        await requestResource('companion_visuals.local_receipt', {
          body: { ...frame, state_revision: projection.state_revision }
        })

        if (scope() && isCurrent()) {
          await refreshVisualPresentation()
        }

        return
      } catch (error) {
        if (retry > 0 || ipcErrorStatus(error) !== 409) {
          throw error
        }

        await refreshVisualPresentation()
      }
    }
  }

  const current = localFrameQueue.then(report)
  localFrameQueue = current.catch(() => undefined)

  return current
}

/** 旧回执被拒绝后由调用方回源；传输失败保留错误，不转报成图片加载失败。 */
export async function sendStaticReceipt(body: ApiSchemas['StageReceipt']): Promise<boolean> {
  const scope = captureAuthScope()

  for (let attempt = 0; scope?.(); attempt += 1) {
    const presentation = $visualsPresentation.get()
    const target = presentation?.static_presentation

    if (
      !target ||
      target.receipt_kind !== null ||
      presentation?.pending_play ||
      $visualPlayback.get() ||
      staticPresentationKey(target) !== staticPresentationKey(body)
    ) {
      return false
    }

    try {
      await visualsApi.receiptStatic(body)

      return true
    } catch (error) {
      if (!scope()) {
        return false
      }

      const status = ipcErrorStatus(error)

      if (status !== 409) {
        if (attempt >= 2 || (status !== null && status < 500)) {
          throw error
        }

        await new Promise<void>(resolve => window.setTimeout(resolve, 1000 * (attempt + 1)))

        continue
      }

      log.info(
        'visuals',
        'Static receipt superseded',
        staticPresentationKey(body),
        error instanceof ApiError ? error.business.details : null
      )

      // 在线代次未变时，普通档位也须收敛已被生活或偏好更新作废的静态目标。
      if (
        error instanceof ApiError &&
        error.code === 'static_presentation_expired' &&
        isRecord(error.business.details) &&
        ['life_changed', 'state_changed'].includes(String(error.business.details.reason))
      ) {
        await visualsApi.restorePresentation()
      }

      return false
    }
  }

  return false
}
