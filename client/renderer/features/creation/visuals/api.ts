import { requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'
import type {
  ActionMediaListResponse,
  PlaybackReceiptKind,
  VisualDetail,
  VisualJob,
  VisualJobCommandRequest,
  VisualJobListResponse,
  VisualListResponse,
  VisualPresentationUpdate,
  VisualRegenerateRequest
} from '@protocol'

import type { ApiOperation } from '../../../../../shared/api'
import type { ApiSchemas } from '../../../../../shared/api.generated'
import { validLibraryPage } from '../../../../../shared/paged-rows'
import { isResourceId } from '../../../../../shared/resource-id'
import { isVisualInterpretation, isVisualReference, validPlayCommand } from '../../../../../shared/visuals'
import { creationSubmitter } from '../creation-request'

import { checkedAnalysis, checkedDetail, checkedJob, validItem, validJob } from './responses'
import type { VisualPlayCommand, VisualsPresentation } from './types'

const submitCreation = creationSubmitter<VisualJob>('da.visuals.creationRequests')
const submitUpgrade = creationSubmitter<VisualJob>('da.visuals.upgradeRequests')

export type VisualsListQuery = ApiOperation<'companion_visuals.list_visuals'>['query']
type VisualJobsListQuery = ApiOperation<'companion_visuals.list_visual_jobs'>['query']

export type VisualReceiptBody = ApiSchemas['VisualReceiptRequest'] & { receipt_kind: PlaybackReceiptKind }

function validCatalog(items: VisualsPresentation['ambient_catalog']) {
  return (
    Array.isArray(items) &&
    items.every(item => {
      const meta = item?.media_semantics

      return (
        isResourceId(item?.visual_id) &&
        Number.isSafeInteger(item.version) &&
        item.version > 0 &&
        typeof item.media_url === 'string' &&
        item.media_url.length > 0 &&
        (item.media_kind === 'image' || item.media_kind === 'video') &&
        (meta === null ||
          (typeof meta?.auto_selectable === 'boolean' &&
            Array.isArray(meta.scene_tags) &&
            Array.isArray(meta.avoid_activity_types) &&
            Array.isArray(meta.avoid_scene_tags)))
      )
    })
  )
}

function checkedPresentation(data: VisualsPresentation) {
  const plan = data?.stage_plan
  const intent = data?.intent

  if (
    !Number.isSafeInteger(data?.presentation_epoch) ||
    data.presentation_epoch < 0 ||
    !Number.isSafeInteger(data.state_revision) ||
    data.state_revision < 0 ||
    (data.default_visual_id !== null && !isResourceId(data.default_visual_id)) ||
    (data.pending_play !== null && !validPlayCommand(data.pending_play)) ||
    !validCatalog(data.ambient_catalog) ||
    (intent !== null &&
      (!Array.isArray(intent?.scene_tags) ||
        !Array.isArray(intent.visual_tags) ||
        !Number.isSafeInteger(intent.life_revision))) ||
    (plan !== null &&
      (!validCatalog(plan?.actor_variants) ||
        !validCatalog(plan.fallback_actor_variants) ||
        !validCatalog(plan.cinematic_variants)))
  ) {
    throw new Error('Invalid stage presentation')
  }

  return data
}

export const visualsApi = {
  analyze: (visualId: string, body: ApiSchemas['ImportAnalysisRequest']): Promise<ApiSchemas['ImportAnalysisView']> =>
    requestResource('companion_visuals.analyze_visual', { path: { visual_id: visualId }, body }).then(checkedAnalysis),
  interpret: (body: ApiSchemas['VisualInterpretRequest']): Promise<ApiSchemas['VisualInterpretation']> =>
    requestResource('companion_visuals.interpret_visual', { body }).then(result => {
      if (!isVisualInterpretation(result)) {
        throw new Error(getStrings().studio.interpretFailed)
      }

      return result
    }),
  creationOptions: (): Promise<ApiSchemas['VisualCreationOptions']> =>
    requestResource('companion_visuals.visual_creation_options').then(result => {
      if (typeof result?.reference_video !== 'boolean') {
        throw new Error(getStrings().visuals.loadFailed)
      }

      return result
    }),
  uploadReference: (
    data: Uint8Array,
    mediaKind: ApiSchemas['VisualReferenceUpload']['media_kind']
  ): Promise<ApiSchemas['VisualReferenceUpload']> =>
    requestResource('companion_visuals.upload_visual_reference', { body: data, query: { media_kind: mediaKind } }).then(
      result => {
        if (!isVisualReference(result) || result.media_kind !== mediaKind) {
          throw new Error(getStrings().studio.referenceFailed)
        }

        return result
      }
    ),
  /** 统一创建入口：同一份草稿复用同一个 request_id，重试不会产生第二个工作项。 */
  create: (draft: Record<string, unknown>): Promise<VisualJob> =>
    submitCreation(draft, request_id =>
      requestResource('companion_visuals.create_visual', { body: { request_id, draft } }).then(job => checkedJob(job))
    ),
  upload: (
    data: Uint8Array,
    query: { filename: string; title?: string; description?: string }
  ): Promise<VisualDetail> =>
    requestResource('companion_visuals.upload_visual', { body: data, query }).then(row => checkedDetail(row)),
  receiptStatic: (body: ApiSchemas['StageReceipt']): Promise<{ ok: boolean }> =>
    requestResource('companion_visuals.static_receipt', { body }),
  list: (query: VisualsListQuery): Promise<VisualListResponse> =>
    requestResource('companion_visuals.list_visuals', { query }).then(page => {
      if (
        !validLibraryPage(
          page,
          query,
          page.visuals,
          item => validItem(item, query.section) && (!query.media_kind || item.media_kind === query.media_kind)
        )
      ) {
        throw new Error(getStrings().visuals.loadFailed)
      }

      return page
    }),
  detail: (visualId: string): Promise<VisualDetail> =>
    requestResource('companion_visuals.get_visual', { path: { visual_id: visualId } }).then(row =>
      checkedDetail(row, visualId)
    ),
  delete: (visualId: string): Promise<void> =>
    requestResource('companion_visuals.delete_visual', { path: { visual_id: visualId } }),
  async listActionMedia(actionId: string, cursor?: string): Promise<ActionMediaListResponse> {
    const query = { limit: 30, cursor }
    const page = await requestResource('companion_visuals.list_action_media', { path: { action_id: actionId }, query })
    const rows = page.media.map(item => ({ id: item.visual_id, item }))

    if (
      !validLibraryPage(
        page,
        query,
        rows,
        ({ item }) =>
          typeof item.outfit_name === 'string' &&
          typeof item.title === 'string' &&
          typeof item.stage_ready === 'boolean' &&
          ['image', 'video'].includes(item.media_kind) &&
          ['actor', 'scene', 'cinematic'].includes(item.asset_kind) &&
          Number.isSafeInteger(item.version) &&
          item.version > 0
      )
    ) {
      throw new Error(getStrings().actions.mediaLoadFailed)
    }

    return page
  },

  regenerate: (visualId: string, body: VisualRegenerateRequest): Promise<VisualJob> =>
    requestResource('companion_visuals.regenerate_visual', { path: { visual_id: visualId }, body }).then(job => {
      if (checkedJob(job).target_visual_id !== visualId) {
        throw new Error(getStrings().visuals.redoFailed)
      }

      return job
    }),
  upgradeToVideo: (visualId: string, expectedVersion: number, description: string): Promise<VisualJob> =>
    submitUpgrade({ visualId, expectedVersion, description }, requestId =>
      requestResource('companion_visuals.upgrade_visual_to_video', {
        path: { visual_id: visualId },
        body: { request_id: requestId, expected_version: expectedVersion, description }
      }).then(job => {
        if (checkedJob(job).target_visual_id !== visualId || job.target_kind !== 'video' || !job.image_upgrade) {
          throw new Error(getStrings().visuals.upgradeFailed)
        }

        return job
      })
    ),
  jobs: (query?: VisualJobsListQuery): Promise<VisualJobListResponse> =>
    requestResource('companion_visuals.list_visual_jobs', { query }).then(page => {
      if (!validLibraryPage(page, query ?? {}, page.jobs, job => validJob(job, query?.section))) {
        throw new Error(getStrings().visuals.jobLoadFailed)
      }

      return page
    }),
  job: (jobId: string): Promise<VisualJob> =>
    requestResource('companion_visuals.get_visual_job', { path: { job_id: jobId } }).then(job =>
      checkedJob(job, jobId)
    ),
  jobCommand: (jobId: string, body: VisualJobCommandRequest): Promise<VisualJob> =>
    requestResource('companion_visuals.command_visual_job', { path: { job_id: jobId }, body }).then(job =>
      checkedJob(job, jobId)
    ),
  presentation: (): Promise<VisualsPresentation> =>
    requestResource('companion_visuals.get_presentation').then(checkedPresentation),
  advancePresentation: (): Promise<VisualsPresentation> =>
    requestResource('companion_visuals.advance_presentation').then(checkedPresentation),
  restorePresentation: (): Promise<VisualPlayCommand | null> =>
    requestResource('companion_visuals.restore_presentation'),
  updatePresentation: (body: VisualPresentationUpdate): Promise<VisualsPresentation> =>
    requestResource('companion_visuals.put_presentation', { body }).then(checkedPresentation),
  /** 播放认领与回执仅当前舞台宿主使用；同一 play_id 只由一个可见舞台认领。 */
  claimPlay: (playId: string, body: ApiSchemas['VisualClaimRequest']): Promise<{ claimed: boolean }> =>
    requestResource('companion_visuals.claim_play', { path: { play_id: playId }, body }),
  receiptPlay: (playId: string, body: VisualReceiptBody): Promise<{ ok: boolean }> =>
    requestResource('companion_visuals.receipt_play', { path: { play_id: playId }, body }),
  /** 导演点播：走完整指令 + 认领 + 回执管线；仅舞台宿主使用。origin 区分用户点播
   * 与生活导演选择，life 请求携带选择时的生活修订供受理端核对意图仍有效。 */
  playVisual: async (
    visualId: string,
    version: number,
    options?: Omit<ApiOperation<'companion_visuals.play_visual'>['query'], 'version'>
  ): Promise<VisualPlayCommand> => {
    const command = await requestResource('companion_visuals.play_visual', {
      path: { visual_id: visualId },
      query: { ...options, version }
    })

    if (!validPlayCommand(command) || command.visual_id !== visualId || command.visual_version !== version) {
      throw new Error('Invalid playback command')
    }

    return command
  }
}
