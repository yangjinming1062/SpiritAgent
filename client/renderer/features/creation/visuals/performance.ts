import { captureAuthScope } from '@/shared/lib/authed-api'
import { ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { visualSurface } from '@/shared/store/surfaces'
import { sleep } from '@runtime'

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
import { $visualPlayback, $visualsPresentation, playClients } from './state'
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

      if (
        !playClients.has(command.play_id) &&
        (visualSurface() !== surface || !(await claimVisualPlay(command.play_id, crypto.randomUUID(), surface)))
      ) {
        return
      }

      await sendVisualReceipt(command.play_id, {
        status: 'interrupted',
        receipt_kind: playClients.get(command.play_id)?.kind ?? command.media_kind,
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

// 后端按 play_id 和 client_id 幂等处理认领与回执。点播本身不能重发。
async function deliverPlayback<T>(current: () => boolean, send: () => Promise<T>) {
  for (let attempt = 0; current(); attempt++) {
    try {
      return await send()
    } catch (error) {
      if (attempt >= 2 || !isUncertainMutationIpc(error)) {
        throw error
      }

      await sleep(attempt === 0 ? 120 : 480)
    }
  }
}

function checkReceipt(response: ApiSchemas['VisualReceiptResponse']) {
  if (response?.ok !== true) {
    throw new Error('Playback receipt not acknowledged')
  }
}

export async function claimVisualPlay(
  playId: string,
  clientId: string,
  surface: VisualTargetSurface
): Promise<boolean> {
  const current = captureAuthScope()

  if (!current) {
    return false
  }

  try {
    const claimed = await deliverPlayback(current, async () => {
      const result = await visualsApi.claimPlay(playId, { client_id: clientId, target_surface: surface })

      if (typeof result?.claimed !== 'boolean') {
        throw new Error('Invalid playback claim response')
      }

      return result.claimed
    })

    if (!current() || !claimed) {
      return false
    }

    if (!playClients.has(playId)) {
      playClients.set(playId, { id: clientId })
    }

    return playClients.get(playId)?.id === clientId
  } finally {
    if (current() && !playClients.has(playId)) {
      performanceSettled(playId)
    }
  }
}

export async function sendVisualReceipt(playId: string, body: Omit<VisualReceiptBody, 'client_id'>): Promise<void> {
  const scope = captureAuthScope()
  const play = playClients.get(playId)

  if (!scope || !play) {
    return
  }

  const starting = body.status === 'started'

  if (play.terminal || (starting && play.started)) {
    return play.terminal ?? play.started
  }

  const command = $performance.get().command
  const loop = starting && command?.play_id === playId && command.loop
  const current = () => scope() && playClients.get(playId) === play

  const send = (status: VisualReceiptBody['status']) =>
    deliverPlayback(current, async () => {
      checkReceipt(await visualsApi.receiptPlay(playId, { ...body, status, client_id: play.id }))
    })

  const report = async () => {
    try {
      await send(body.status)

      if (loop) {
        await send('finished')
      }
    } catch (error) {
      if (current() && starting && !play.terminal) {
        interruptPerformance(playId, 'Playback acknowledgment failed')
      }

      throw error
    } finally {
      // 释放本地播放槽；服务器是否接受由响应和播放事件判定。
      if (current() && (!starting || loop)) {
        playClients.delete(playId)
        performanceSettled(playId, body.status === 'failed')
      }
    }
  }

  const previous = play.started ?? Promise.resolve()
  const delivery = previous.then(report, report)

  if (!starting || loop) {
    play.terminal = delivery
  }

  if (starting) {
    play.started = delivery
    play.kind = body.receipt_kind
    performanceStarted(playId)
  }

  return delivery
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
        checkReceipt(
          await requestResource('companion_visuals.local_receipt', {
            body: { ...frame, state_revision: projection.state_revision }
          })
        )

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
      checkReceipt(await visualsApi.receiptStatic(body))

      return true
    } catch (error) {
      if (!scope()) {
        return false
      }

      const status = ipcErrorStatus(error)

      if (status !== 409) {
        if (attempt >= 2 || !isUncertainMutationIpc(error)) {
          throw error
        }

        await sleep(1000 * (attempt + 1))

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
