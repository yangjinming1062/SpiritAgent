import { onMount } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { $dayPhase } from '@/shared/lib/day-phase'
import { ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { $presentation } from '@/shared/store/presentation'
import type { VisualDetail, VisualJob, VisualJobCommand, VisualPresentationUpdate } from '@protocol'

import type { ApiSchemas } from '../../../../../shared/api.generated'

import type { VisualsListQuery } from './api'
import { visualsApi } from './api'
import { $ambientLoopChoice, $failedStageMedia, $wakePerformance, feedDirectorPresentation } from './director'
import { performanceSettled, receivePerformanceCommand } from './performance-scheduler'
import { $stagePlan, deriveStagePlan } from './stage-plan'
import {
  $visualPlayback,
  $visualsDetail,
  $visualsDetailError,
  $visualsError,
  $visualsJobs,
  $visualsLibraryPage,
  $visualsLoading,
  $visualsPresentation,
  $visualsPresentationError,
  playClients,
  receiptKinds,
  receiptQueues,
  visualsState
} from './state'
import type { VisualPlayCommand, VisualsPresentation } from './types'

export async function refreshVisuals(query?: VisualsListQuery): Promise<void> {
  const scope = captureAuthScope()

  if (!scope) {
    return
  }

  if (query) {
    if (query.section !== visualsState.refreshQuery?.section) {
      $visualsError.set(null)
    }

    visualsState.refreshQuery = query
  }

  if (!visualsState.refreshQuery) {
    return
  }

  visualsState.refreshQueued = true

  if (visualsState.refreshRequest) {
    return visualsState.refreshRequest
  }

  const currentEpoch = visualsState.epoch
  const current = (): boolean => scope() && visualsState.epoch === currentEpoch
  $visualsLoading.set(true)

  const request = (async (): Promise<void> => {
    while (visualsState.refreshQueued && current() && visualsState.refreshQuery) {
      const pending = visualsState.refreshQuery
      visualsState.refreshQueued = false

      try {
        const section = pending.section ?? 'complete'

        const [list, jobs] = await Promise.all([visualsApi.list({ ...pending, section }), visualsApi.jobs({ section })])

        if (!current()) {
          return
        }

        if (pending === visualsState.refreshQuery) {
          $visualsLibraryPage.set({ ...list, section, jobs: jobs.jobs })
          $visualsError.set(null)
        }
      } catch (error) {
        if (current() && pending === visualsState.refreshQuery) {
          $visualsError.set(String(error))
        }
      }
    }
  })().finally(() => {
    if (visualsState.refreshRequest === request) {
      visualsState.refreshRequest = null
    }

    if (current()) {
      $visualsLoading.set(false)
    }
  })

  visualsState.refreshRequest = request

  return request
}

/** 普通读取合并在途请求；写入后 fresh 读取使旧快照失效，迟到回写仍受账户与代次守卫。 */
export function loadVisualDetail(visualId: string, options: { fresh?: boolean } = {}): Promise<VisualDetail> {
  const scope = captureAuthScope()

  if (!options.fresh && visualsState.detailRequest?.id === visualId) {
    return visualsState.detailRequest.request
  }

  const currentEpoch = visualsState.epoch
  $visualsDetailError.set(null)

  const request = visualsApi
    .detail(visualId)
    .then(detail => {
      if (scope?.() && visualsState.epoch === currentEpoch && visualsState.detailRequest?.request === request) {
        $visualsDetail.set({ id: visualId, detail })
        $visualsDetailError.set(null)
      }

      return detail
    })
    .catch(error => {
      if (scope?.() && visualsState.epoch === currentEpoch && visualsState.detailRequest?.request === request) {
        if (ipcErrorStatus(error) === 404 && $visualsDetail.get()?.id === visualId) {
          $visualsDetail.set(null)
        }

        $visualsDetailError.set(String(error))
      }

      throw error
    })
    .finally(() => {
      if (visualsState.detailRequest?.request === request) {
        visualsState.detailRequest = null
      }
    })

  visualsState.detailRequest = { id: visualId, request }

  return request
}

export function clearVisualDetail(): void {
  visualsState.detailRequest = null
  $visualsDetail.set(null)
  $visualsDetailError.set(null)
}

export function refreshVisualPresentation(): Promise<boolean> {
  const scope = captureAuthScope()

  if (!scope) {
    return Promise.resolve(false)
  }

  const currentEpoch = visualsState.epoch

  const request: Promise<boolean> = visualsApi
    .presentation()
    .then(
      response => ({ response }),
      (error: unknown) => ({ error })
    )
    .then(result => {
      if (!scope() || visualsState.epoch !== currentEpoch) {
        return false
      }

      // 并发读取只发布最后一次结果；等待写入确认的调用方也跟随这次读取。
      if (request !== visualsState.presentationRequest) {
        return visualsState.presentationRequest ?? false
      }

      if ('error' in result) {
        $visualsPresentationError.set(String(result.error))

        return false
      }

      publishPresentation(result.response)

      return true
    })

  visualsState.presentationRequest = request

  return request
}

export async function setVisualPreferences(body: VisualPresentationUpdate): Promise<string | null> {
  const scope = captureAuthScope()
  let response: VisualsPresentation

  try {
    response = await visualsApi.updatePresentation(body)
  } catch (error) {
    if (
      scope?.() &&
      isUncertainMutationIpc(error) &&
      body.default_visual_id !== undefined &&
      (await refreshVisualPresentation()) &&
      scope() &&
      $visualsPresentation.get()?.default_visual_id === body.default_visual_id
    ) {
      return null
    }

    throw error
  }

  if (scope?.()) {
    // 壁纸偏好可在演出期间修改，同一呈现修订的在途读取不能覆盖保存结果。
    publishPresentation(response)
    void refreshVisualPresentation()
  }

  return response.wallpaper_outfit_changed_name ?? null
}

function publishPresentation(response: VisualsPresentation): void {
  const previous = $visualsPresentation.get()

  if (
    previous &&
    (response.presentation_epoch < previous.presentation_epoch ||
      (response.presentation_epoch === previous.presentation_epoch &&
        response.state_revision < previous.state_revision))
  ) {
    return
  }

  if (
    previous &&
    response.presentation_epoch === previous.presentation_epoch &&
    (response.intent?.life_revision ?? -1) < (previous.intent?.life_revision ?? -1)
  ) {
    response = { ...response, intent: previous.intent }
  }

  if (previous?.rhythm && (response.rhythm?.revision ?? -1) < previous.rhythm.revision) {
    return
  }

  $visualsPresentation.set(response)
  $visualsPresentationError.set(null)

  const command = $visualPlayback.get()

  if (
    command &&
    (command.presentation_epoch < response.presentation_epoch ||
      (command.presentation_epoch === response.presentation_epoch &&
        command.state_revision < response.state_revision) ||
      Date.parse(command.expires_at) <= Date.now())
  ) {
    $visualPlayback.set(null)
  }
}

// 呈现与待播指令任一变化都重新解析统一舞台计划；窗口与桌面消费同一份。
// 导演只在舞台宿主装配后接收刷新；常驻循环的本地选择参与主体层解析，
// 且轮换是导演自身的输出，不回灌导演（避免重入选择循环）。
function refreshStagePlan(): void {
  feedDirectorPresentation($visualsPresentation.get())
  updateStagePlan()
}

function updateStagePlan(): void {
  const presentation = $visualsPresentation.get()
  $stagePlan.set(
    deriveStagePlan(presentation, null, {
      surface: $presentation.get().effectiveMode === 'desktop' ? 'desktop' : 'sprite',
      ambient: $ambientLoopChoice.get(),
      wake: $wakePerformance.get(),
      failedMedia: $failedStageMedia.get()
    })
  )
}

$visualsPresentation.listen(refreshStagePlan)
$ambientLoopChoice.listen(updateStagePlan)
$failedStageMedia.listen(updateStagePlan)
$wakePerformance.listen(updateStagePlan)
$presentation.listen(updateStagePlan)
onMount($stagePlan, () => $dayPhase.listen(updateStagePlan))

export async function regenerateVisual(
  visualId: string,
  body: Parameters<typeof visualsApi.regenerate>[1]
): Promise<VisualJob> {
  const job = await visualsApi.regenerate(visualId, body)
  await Promise.all([refreshVisuals(), refreshVisualJobs(), refreshVisualPresentation()])

  return job
}

/** 只读任务摘要：登录、重连与活动投影补读用，不触碰列表筛选。 */
export async function refreshVisualJobs(): Promise<void> {
  const scope = captureAuthScope()

  if (!scope) {
    return
  }

  const currentEpoch = visualsState.epoch
  const request = ++visualsState.jobSummaryRequest

  const current = (): boolean =>
    scope() && visualsState.epoch === currentEpoch && request === visualsState.jobSummaryRequest

  try {
    const jobs = await visualsApi.jobs()

    if (current()) {
      $visualsJobs.set(jobs.jobs)
    }
  } catch (error) {
    if (current()) {
      log.warn('visuals', 'Job summary refresh failed', error)
    }
  }
}

export async function commandVisualJob(jobId: string, command: VisualJobCommand): Promise<void> {
  const scope = captureAuthScope()
  let job: VisualJob

  try {
    job = await visualsApi.jobCommand(jobId, { command })
  } catch (error) {
    if (!scope?.() || !isUncertainMutationIpc(error)) {
      throw error
    }

    // A lost command reply does not justify replaying a mutation against a newer job state.
    job = await visualsApi.job(jobId).catch(cause => {
      log.warn('visuals', 'Could not confirm visual job command', cause)

      throw error
    })

    if (
      !scope() ||
      (command === 'cancel' && job.state !== 'cancelled') ||
      (command === 'pause' && !job.commands.includes('resume')) ||
      (command === 'resume' && !job.commands.includes('pause') && job.state !== 'succeeded')
    ) {
      throw error
    }
  }

  if (!scope?.()) {
    return
  }

  $visualsJobs.set([job, ...$visualsJobs.get().filter(current => current.id !== job.id)])
  await Promise.all([refreshVisuals(), refreshVisualJobs()])
}

/** 播放认领：同一 play_id 只由一个可见舞台认领，认领后才允许上报回执。 */
function publishPlayCommand(command: VisualPlayCommand): void {
  const previous = $visualPlayback.get()
  const presentation = $visualsPresentation.get()

  if (
    (presentation &&
      (presentation.presentation_epoch > command.presentation_epoch ||
        (presentation.presentation_epoch === command.presentation_epoch &&
          presentation.state_revision > command.state_revision))) ||
    (previous &&
      (previous.play_id === command.play_id ||
        previous.presentation_epoch > command.presentation_epoch ||
        (previous.presentation_epoch === command.presentation_epoch &&
          previous.state_revision > command.state_revision)))
  ) {
    return
  }

  $visualPlayback.set(command)
  receivePerformanceCommand(command)
}

export async function playVisualOnce(visualId: string, version: number): Promise<void> {
  const scope = captureAuthScope()
  const command = await visualsApi.playVisual(visualId, version, { play_once: true })

  if (scope?.() === true) {
    publishPlayCommand(command)
  }
}

/**
 * 网关事件：`companion.visual.updated` 刷新库与呈现，`companion.visual.play`
 * 派发播放指令（载荷为播放指令本身），`companion.visual.playback` 同步播放账本。
 * 载荷类型由网关事件联合契约保证。
 */
export function handleVisualEvent(
  name:
    | 'companion.visual.updated'
    | 'companion.visual.initial_requested'
    | 'companion.visual.play'
    | 'companion.visual.playback',
  payload:
    | ApiSchemas['RpcVisualUpdatedEvent']
    | ApiSchemas['RpcEmptyResult']
    | VisualPlayCommand
    | ApiSchemas['RpcVisualPlaybackEvent']
    | null
): boolean {
  switch (name) {
    case 'companion.visual.updated':
    case 'companion.visual.initial_requested': {
      void refreshVisuals()
      void refreshVisualJobs()
      void refreshVisualPresentation()
      const selected = visualsState.detailRequest?.id ?? $visualsDetail.get()?.id

      if (selected) {
        void loadVisualDetail(selected, { fresh: true }).catch(error =>
          log.warn('visuals', 'Visual detail refresh failed', error)
        )
      }

      return true
    }

    case 'companion.visual.play': {
      const command = payload as VisualPlayCommand | ApiSchemas['RpcVisualPlaybackEvent'] | null

      if (!command || !('play_id' in command) || !('expires_at' in command)) {
        log.warn('visuals', 'Invalid playback command ignored')

        return true
      }

      if (Date.parse(command.expires_at) > Date.now()) {
        publishPlayCommand(command)
      } else {
        log.warn('visuals', 'Expired playback request ignored', command.play_id)
      }

      return true
    }

    case 'companion.visual.playback': {
      const state = payload as ApiSchemas['RpcVisualPlaybackEvent'] | null
      const current = $visualPlayback.get()

      // 播放账本终态清除对应指令，失效指令不再占据呈现。
      if (
        current &&
        state !== null &&
        state.play_id === current.play_id &&
        (state.status === 'finished' || state.status === 'failed' || state.status === 'expired')
      ) {
        $visualPlayback.set(null)
      }

      if (state && ['finished', 'failed', 'expired'].includes(state.status)) {
        performanceSettled(state.play_id)
        void refreshVisualPresentation()
      }

      return true
    }
  }
}

function resetVisualsForAccount(): void {
  visualsState.epoch += 1
  visualsState.refreshQuery = null
  visualsState.refreshQueued = false
  visualsState.refreshRequest = null
  visualsState.detailRequest = null
  visualsState.presentationRequest = null
  playClients.clear()
  receiptQueues.clear()
  receiptKinds.clear()
  $visualsLibraryPage.set(null)
  $visualsJobs.set([])
  $visualsLoading.set(false)
  $visualsError.set(null)
  $visualsDetail.set(null)
  $visualsDetailError.set(null)
  $visualsPresentation.set(null)
  $visualsPresentationError.set(null)
  $visualPlayback.set(null)
  feedDirectorPresentation(null)
  $stagePlan.set(deriveStagePlan(null, null))
}

registerStorageClearHandler(resetVisualsForAccount)
