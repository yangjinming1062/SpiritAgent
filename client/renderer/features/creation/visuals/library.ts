import { onMount } from 'nanostores'

import { captureAuthScope, refreshOnSignal } from '@/shared/lib/authed-api'
import { $dayPhase } from '@/shared/lib/day-phase'
import { deepEqual } from '@/shared/lib/deep-equal'
import { ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { $presentation } from '@/shared/store/presentation'
import { getStrings } from '@/shared/strings'
import type { VisualJob, VisualJobCommand, VisualPresentationUpdate } from '@protocol'

import type { ApiSchemas } from '../../../../../shared/api.generated'

import type { VisualsListQuery } from './api'
import { visualsApi } from './api'
import {
  $ambientLoopChoice,
  $failedStageMedia,
  $wakePerformance,
  feedDirectorPresentation,
  stageChangeDue
} from './director'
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
  playClients
} from './state'
import type { VisualPlayCommand, VisualsPresentation } from './types'

let libraryQuery: VisualsListQuery | null = null
let selectedId: string | null = null
let pendingDetail: Promise<boolean> | null = null

const readLibrary = refreshOnSignal(async current => {
  const query = libraryQuery

  if (!query) {
    return false
  }

  const section = query.section ?? 'complete'

  try {
    const [list, jobs] = await Promise.all([visualsApi.list({ ...query, section }), visualsApi.jobs({ section })])

    if (!current()) {
      return false
    }

    $visualsLibraryPage.set({ ...list, section, cursor: query.cursor ?? null, jobs: jobs.jobs })
    $visualsError.set(null)

    return true
  } catch (error) {
    if (current()) {
      $visualsError.set(String(error))
    }

    return false
  } finally {
    if (current()) {
      $visualsLoading.set(false)
    }
  }
})

export async function refreshVisuals(query?: VisualsListQuery): Promise<void> {
  if (!captureAuthScope()) {
    return
  }

  if (query && !deepEqual(query, libraryQuery)) {
    libraryQuery = query
    $visualsLibraryPage.set(null)
    $visualsError.set(null)
  }

  if (!libraryQuery) {
    return
  }

  $visualsLoading.set(true)
  await readLibrary()
}

const readDetail = refreshOnSignal(async live => {
  const id = selectedId

  if (!id) {
    return false
  }

  const current = () => live() && selectedId === id

  try {
    const detail = await visualsApi.detail(id)

    if (!current()) {
      return false
    }

    $visualsDetail.set({ id, detail })
    $visualsDetailError.set(null)

    return true
  } catch (error) {
    if (current()) {
      if (ipcErrorStatus(error) === 404) {
        $visualsDetail.set(null)
      }

      $visualsDetailError.set(String(error))
      log.warn('visuals', 'Detail read failed', error)
    }

    return false
  }
})

// 普通轮询共用当前读取，写入和推送需核对更新后的状态。
export function loadVisualDetail(visualId: string, { fresh = false } = {}): Promise<boolean> {
  if (!captureAuthScope() || (fresh && selectedId !== visualId)) {
    return Promise.resolve(false)
  }

  if (selectedId !== visualId) {
    clearVisualDetail()
    selectedId = visualId
  } else if (!fresh && pendingDetail) {
    return pendingDetail
  }

  const request = readDetail().finally(() => {
    if (pendingDetail === request) {
      pendingDetail = null
    }
  })

  pendingDetail = request

  return request
}

export function clearVisualDetail(): void {
  selectedId = null
  pendingDetail = null
  $visualsDetail.set(null)
  $visualsDetailError.set(null)
}

export const refreshVisualPresentation = refreshOnSignal(async current => {
  try {
    const response = await (stageChangeDue() ? visualsApi.advancePresentation() : visualsApi.presentation())

    return current() && publishPresentation(response)
  } catch (error) {
    if (current()) {
      $visualsPresentationError.set(String(error))
    }

    return false
  }
})

export async function setVisualPreferences(body: VisualPresentationUpdate): Promise<string | null> {
  const scope = captureAuthScope()
  let response: VisualsPresentation

  try {
    response = await visualsApi.updatePresentation(body)

    if (body.default_visual_id !== undefined && response.default_visual_id !== body.default_visual_id) {
      throw new Error('Wallpaper preference was not confirmed')
    }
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

function publishPresentation(response: VisualsPresentation): boolean {
  const previous = $visualsPresentation.get()

  if (
    previous &&
    (response.presentation_epoch < previous.presentation_epoch ||
      (response.presentation_epoch === previous.presentation_epoch &&
        response.state_revision < previous.state_revision))
  ) {
    return false
  }

  if (
    previous &&
    response.presentation_epoch === previous.presentation_epoch &&
    (response.intent?.life_revision ?? -1) < (previous.intent?.life_revision ?? -1)
  ) {
    response = { ...response, intent: previous.intent }
  }

  if (previous?.rhythm && (response.rhythm?.revision ?? -1) < previous.rhythm.revision) {
    return false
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

  return true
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

export const refreshVisualJobs = refreshOnSignal(async current => {
  try {
    const { jobs } = await visualsApi.jobs()

    if (!current()) {
      return false
    }

    if (!deepEqual(jobs, $visualsJobs.get())) {
      $visualsJobs.set(jobs)
    }

    return true
  } catch (error) {
    if (current()) {
      log.warn('visuals', 'Job summary refresh failed', error)
    }

    return false
  }
})

function confirmedCommand(job: VisualJob, command: VisualJobCommand): boolean {
  switch (command) {
    case 'cancel':
      return job.state === 'cancelled'

    case 'pause':
      return job.commands.includes('resume')

    case 'resume':
      return job.commands.includes('pause') || job.state === 'succeeded'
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

    job = await visualsApi.job(jobId)
  }

  if (!scope?.()) {
    return
  }

  if (!confirmedCommand(job, command)) {
    void refreshVisualJobs()
    throw new Error(getStrings().visuals.jobCommandFailed)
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

      if (selectedId) {
        void loadVisualDetail(selectedId, { fresh: true })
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

      if (state && ['finished', 'failed', 'expired'].includes(state.status)) {
        if (current?.play_id === state.play_id) {
          $visualPlayback.set(null)
        }

        playClients.delete(state.play_id)
        performanceSettled(state.play_id)
        void refreshVisualPresentation()
      }

      return true
    }
  }
}

function resetVisualsForAccount(): void {
  libraryQuery = null
  clearVisualDetail()
  playClients.clear()
  $visualsLibraryPage.set(null)
  $visualsJobs.set([])
  $visualsLoading.set(false)
  $visualsError.set(null)
  $visualsPresentation.set(null)
  $visualsPresentationError.set(null)
  $visualPlayback.set(null)
  feedDirectorPresentation(null)
  $stagePlan.set(deriveStagePlan(null, null))
}

registerStorageClearHandler(resetVisualsForAccount)
