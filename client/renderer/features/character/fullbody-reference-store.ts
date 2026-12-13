import { atom } from 'nanostores'

import { backendDetailMessage, ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import {
  currentClearEpoch,
  persistString,
  registerCompanionStorageKey,
  registerStorageClearHandler,
  storedJson
} from '@/shared/lib/storage'
import { getStrings } from '@/shared/strings'
import { assetKey } from '@client-shared/asset-url'
import type { AvatarAppearance, ImageReviseMode } from '@protocol'

import type { ApiSchemas } from '../../../../shared/api.generated'
import { isRecord } from '../../../../shared/is-record'
import { validReviewCandidate } from '../../../../shared/media-review'
import { isResourceId } from '../../../../shared/resource-id'

import { parseImageDataUrl, type PickedImage, resolvePortraitUrl } from './avatar-image'
import { $activeAvatarId, $avatarAppearance, applyPortrait, hydratePortrait, validAvatar } from './portrait-store'

interface FullbodyReferenceState {
  avatarId: string | null
  rawUrl: string | null
  previewUrl: string | null
  busy: boolean
  error: 'load' | 'generate' | 'preview' | null
  errorMessage: string | null
  candidateId: string | null
  candidateStatus: 'pending' | 'ready' | 'failed' | null
  candidateError: string | null
  candidateChoice?: { jobId: string; revision: number; id: string } | null
  history: FullbodyReferenceVersion[]
}

interface FullbodyReferenceRecord {
  id: string
  rawUrl: string
}

type FullbodyReferenceIndex = Record<string, FullbodyReferenceRecord[]>

export interface FullbodyReferenceVersion extends FullbodyReferenceRecord {
  previewUrl: string
}

const EMPTY_STATE: FullbodyReferenceState = {
  avatarId: null,
  rawUrl: null,
  previewUrl: null,
  busy: false,
  error: null,
  errorMessage: null,
  candidateId: null,
  candidateStatus: null,
  candidateError: null,
  history: []
}

type Candidate = ApiSchemas['FullbodyCandidateResponse']
type Reference = Candidate | AvatarAppearance

function checkCandidate(candidate: Candidate, avatarId: string) {
  const status = candidate?.status

  if (
    !isResourceId(candidate?.id) ||
    candidate.avatar_id !== avatarId ||
    (status !== 'pending' && status !== 'ready' && status !== 'failed') ||
    (candidate.review_job_id !== null && !isResourceId(candidate.review_job_id)) ||
    (candidate.error !== null && typeof candidate.error !== 'string') ||
    typeof candidate.image_url !== 'string' ||
    !candidate.image_url.trim()
  ) {
    throw new Error('Invalid fullbody candidate')
  }

  return status
}

export function fullbodyImage(response: Reference, avatarId: string): string {
  if ('avatar_id' in response) {
    checkCandidate(response, avatarId)

    return response.image_url
  }

  if (!validAvatar(response) || response.id !== avatarId || !response.seed_fullbody_url.trim()) {
    throw new Error('Invalid fullbody reference')
  }

  return response.seed_fullbody_url
}

export async function confirmFullbodySeed(avatarId: string, expectedUrl: string, live: () => boolean): Promise<void> {
  const current = () => live() && $activeAvatarId.get() === avatarId
  const failure = getStrings().onboarding.bodyConfirmFailed

  if (!current()) {
    throw new Error(failure)
  }

  let confirmed: AvatarAppearance

  try {
    confirmed = await requestResource('companion.post_fullbody_confirm', {
      path: { avatar_id: avatarId },
      body: { expected_url: expectedUrl }
    })
  } catch (error) {
    if (!current() || !isUncertainMutationIpc(error)) {
      throw error
    }

    confirmed = await requestResource('companion.get_avatar')

    if (!validAvatar(confirmed) || !confirmed.is_fullbody_confirmed) {
      throw error
    }
  }

  if (!current() || !validAvatar(confirmed) || confirmed.id !== avatarId || !confirmed.is_fullbody_confirmed) {
    throw new Error(failure)
  }

  // 草稿转正会换路径。并发确认可能返回别处已确认的版本，需与本次预览核对。
  if (assetKey(confirmed.seed_fullbody_url) !== assetKey(expectedUrl)) {
    const base = $fullbodyReference.get()

    const [before, after] = await Promise.all([
      base.avatarId === avatarId && base.rawUrl === expectedUrl && base.previewUrl
        ? base.previewUrl
        : resolvePortraitUrl(expectedUrl, { preferCache: true }),
      resolvePortraitUrl(confirmed.seed_fullbody_url, { preferCache: true })
    ])

    if (!before || before !== after) {
      throw new Error(failure)
    }
  }

  await applyPortrait(confirmed, current)

  if (!current() || $avatarAppearance.get() !== confirmed) {
    throw new Error(failure)
  }
}

async function readCandidateChoice(candidate: Candidate | null): Promise<FullbodyReferenceState['candidateChoice']> {
  if (!candidate?.review_job_id || candidate.status === 'ready') {
    return null
  }

  const job = await requestResource('media.get_media_job', { path: { job_id: candidate.review_job_id } })
  const slot = job?.slots?.[0]
  const choice = slot?.candidates?.[0]

  if (
    job?.id !== candidate.review_job_id ||
    job.kind !== 'appearance.fullbody_review' ||
    !Number.isSafeInteger(job.revision) ||
    job.revision < 0 ||
    slot?.slot !== 0 ||
    slot.media_id !== candidate.id ||
    !validReviewCandidate(choice) ||
    choice.media_type !== 'image' ||
    choice.can_approve !== true
  ) {
    throw new Error('Invalid fullbody review')
  }

  return { jobId: job.id, revision: job.revision, id: choice.id }
}

function isFullbodyReferenceIndex(value: unknown): value is FullbodyReferenceIndex {
  if (!isRecord(value)) {
    return false
  }

  return Object.entries(value).every(
    ([avatarId, entries]) =>
      isResourceId(avatarId) &&
      Array.isArray(entries) &&
      entries.every(entry => isRecord(entry) && typeof entry.id === 'string' && typeof entry.rawUrl === 'string')
  )
}

const FULLBODY_HISTORY_STORAGE_KEY = registerCompanionStorageKey('da.companion.fullbody-reference-history')

export const $fullbodyReference = atom<FullbodyReferenceState>(EMPTY_STATE)

const MAX_HISTORY = 5
let operationVersion = 0
let pending: { kind: Operation['kind']; promise: Promise<boolean> } | null = null

function appendHistory(
  current: FullbodyReferenceVersion[],
  next: FullbodyReferenceVersion
): FullbodyReferenceVersion[] {
  const unique = current.filter(entry => entry.id !== next.id && assetKey(entry.rawUrl) !== assetKey(next.rawUrl))

  return [...unique, next].slice(-MAX_HISTORY)
}

function historyRecord(entry: FullbodyReferenceVersion): FullbodyReferenceRecord {
  return { id: entry.id, rawUrl: entry.rawUrl }
}

function loadHistoryIndex(): FullbodyReferenceIndex {
  return storedJson<FullbodyReferenceIndex>(FULLBODY_HISTORY_STORAGE_KEY, {}, isFullbodyReferenceIndex)
}

async function resolveHistory(avatarId: string): Promise<FullbodyReferenceVersion[]> {
  const stored = loadHistoryIndex()[avatarId] ?? []

  const resolved = await Promise.all(
    stored.slice(-MAX_HISTORY).map(async entry => {
      const previewUrl = await resolvePortraitUrl(entry.rawUrl, { cacheOnly: true })

      return previewUrl ? { ...entry, previewUrl } : null
    })
  )

  return resolved.filter((entry): entry is FullbodyReferenceVersion => entry !== null)
}

function saveHistory(avatarId: string, entries: FullbodyReferenceVersion[]): void {
  const next = { ...loadHistoryIndex() }

  if (entries.length > 0) {
    next[avatarId] = entries.map(historyRecord)
  } else {
    delete next[avatarId]
  }

  persistString(FULLBODY_HISTORY_STORAGE_KEY, Object.keys(next).length > 0 ? JSON.stringify(next) : null)
}

function clearReference(): void {
  operationVersion += 1
  pending = null
  $fullbodyReference.set(EMPTY_STATE)
}

registerStorageClearHandler(clearReference)
$activeAvatarId.listen(clearReference)

// 开始一次改写参考图状态的操作并使更早的操作作废；返回的判活函数在换号、换头像、重置或被更新的操作取代后为 false。
function beginOperation(avatarId: string): () => boolean {
  const version = ++operationVersion
  const epoch = currentClearEpoch()

  return () => version === operationVersion && epoch === currentClearEpoch() && $activeAvatarId.get() === avatarId
}

type Operation =
  | { kind: 'load'; reload?: boolean; avatar?: AvatarAppearance }
  | { kind: 'generate'; feedback: string; reference: PickedImage | null; mode: ImageReviseMode }
  | { kind: 'restore'; version: FullbodyReferenceVersion }

function updateReference(avatarId: string, action: Operation): Promise<boolean> {
  if ($activeAvatarId.get() !== avatarId) {
    return Promise.resolve(false)
  }

  if (pending) {
    return action.kind === 'load' || pending.kind === action.kind ? pending.promise : Promise.resolve(false)
  }

  const isCurrent = beginOperation(avatarId)
  const previous = $fullbodyReference.get()
  const base = previous.avatarId === avatarId ? previous : { ...EMPTY_STATE, avatarId }
  $fullbodyReference.set({ ...base, busy: true, error: null, errorMessage: null })

  const run = async (): Promise<boolean> => {
    let history = base.history

    try {
      let response: Reference

      if (action.kind === 'load') {
        history = await resolveHistory(avatarId)

        if (!isCurrent()) {
          return false
        }

        const avatar = action.avatar ?? ((await hydratePortrait()) ? $avatarAppearance.get() : null)

        if (!isCurrent()) {
          return false
        }

        if (!avatar || avatar.id !== avatarId) {
          throw new Error('Could not load current avatar')
        }

        const candidate = await requestResource('companion.get_fullbody_candidate', { path: { avatar_id: avatarId } })
        response = candidate === null ? avatar : candidate
      } else if (action.kind === 'restore') {
        const image = parseImageDataUrl(action.version.previewUrl)

        if (!image) {
          throw new Error('Invalid fullbody preview')
        }

        response = await requestResource('companion.post_fullbody_adopt', {
          path: { avatar_id: avatarId },
          body: { image: image.base64, content_type: image.contentType }
        })
      } else {
        const { mode, feedback, reference } = action
        response = await requestResource('companion.post_fullbody_reference', {
          path: { avatar_id: avatarId },
          body: {
            feedback: feedback.trim() || undefined,
            mode,
            candidate_id: base.candidateId ?? undefined,
            ...(mode !== 'edit' && reference ? { image: reference.base64, content_type: reference.contentType } : {})
          }
        })
      }

      if (!isCurrent()) {
        return false
      }

      const candidate = 'avatar_id' in response ? response : null
      const candidateStatus = candidate ? checkCandidate(candidate, avatarId) : null

      const rawUrl =
        'avatar_id' in response
          ? response.image_url
          : action.kind === 'load'
            ? response.seed_fullbody_url || null
            : fullbodyImage(response, avatarId)

      const reload = action.kind === 'load' && action.reload
      const sameImage = rawUrl && base.rawUrl && assetKey(rawUrl) === assetKey(base.rawUrl)

      const [candidateChoice, previewUrl] = await Promise.all([
        readCandidateChoice(candidate),
        sameImage && !reload && base.previewUrl
          ? base.previewUrl
          : resolvePortraitUrl(rawUrl, { preferCache: !reload, reload })
      ])

      if (!isCurrent()) {
        return false
      }

      if (action.kind !== 'load' && 'asset_url' in response) {
        await applyPortrait(response, isCurrent)

        if (!isCurrent()) {
          return false
        }
      }

      if (action.kind === 'restore' || (action.kind === 'generate' && !candidate)) {
        if (action.kind === 'restore') {
          history = history.filter(entry => entry.id !== action.version.id)
        }

        if (!sameImage && base.rawUrl && base.previewUrl && !base.error) {
          history = appendHistory(history, {
            id: crypto.randomUUID(),
            rawUrl: base.rawUrl,
            previewUrl: base.previewUrl
          })
        }

        saveHistory(avatarId, history)
      }

      $fullbodyReference.set({
        avatarId,
        rawUrl,
        previewUrl,
        history,
        busy: false,
        error: rawUrl && !previewUrl ? 'preview' : null,
        errorMessage: null,
        candidateId: candidate?.id ?? null,
        candidateStatus,
        candidateChoice,
        candidateError:
          candidate?.error ??
          (candidate && candidateStatus !== 'ready' && !candidateChoice
            ? getStrings().settings.persona.fullbodyReference.acceptCandidateFailed
            : null)
      })

      return !rawUrl || !!previewUrl
    } catch (error) {
      if (isCurrent()) {
        log.warn('fullbody-reference', 'Could not update fullbody reference', error)
        $fullbodyReference.set({
          ...base,
          history,
          busy: false,
          error: action.kind === 'load' ? 'load' : 'generate',
          errorMessage: backendDetailMessage(error, '') || null
        })
      }

      return false
    }
  }

  // 切页或重复点击不重发生成请求。
  const promise = run().finally(() => {
    if (pending?.promise === promise) {
      pending = null
    }
  })

  pending = { kind: action.kind, promise }

  return promise
}

export function restoreFullbodyReferenceVersion(avatarId: string, versionId: string): Promise<boolean> {
  const current = $fullbodyReference.get()
  const version = current.history.find(entry => entry.id === versionId)

  return current.avatarId === avatarId && !current.busy && version
    ? updateReference(avatarId, { kind: 'restore', version })
    : Promise.resolve(false)
}

export function clearFullbodyReferenceHistory(avatarId: string): void {
  saveHistory(avatarId, [])
  const current = $fullbodyReference.get()

  if (current.avatarId === avatarId) {
    $fullbodyReference.set({ ...current, history: [] })
  }
}

export function hydrateFullbodyReference(
  avatarId: string,
  options?: { reload?: boolean; avatar?: AvatarAppearance }
): Promise<boolean> {
  if ($fullbodyReference.get().busy && !pending) {
    return Promise.resolve(false)
  }

  return updateReference(avatarId, { kind: 'load', ...options })
}

export function regenerateFullbodyReference(
  avatarId: string,
  feedback: string,
  reference: PickedImage | null = null,
  mode: ImageReviseMode = 'regenerate'
): Promise<boolean> {
  if ($fullbodyReference.get().busy && !pending) {
    return Promise.resolve(false)
  }

  return updateReference(avatarId, { kind: 'generate', feedback, reference, mode })
}

export async function acceptFullbodyCandidate(avatarId: string): Promise<boolean> {
  const current = $fullbodyReference.get()

  if (
    current.avatarId !== avatarId ||
    !current.candidateId ||
    !current.rawUrl ||
    current.error ||
    current.busy ||
    $activeAvatarId.get() !== avatarId
  ) {
    return false
  }

  const isCurrent = beginOperation(avatarId)
  $fullbodyReference.set({ ...current, busy: true, errorMessage: null })

  try {
    let response: ApiSchemas['AvatarAssetResponse']

    if (current.candidateStatus === 'ready') {
      response = await requestResource('companion.post_fullbody_candidate_accept', {
        path: { avatar_id: avatarId, candidate_id: current.candidateId }
      })
    } else {
      const choice = current.candidateChoice

      if (!choice) {
        throw new Error('原候选版本尚未核对，请刷新后重试')
      }

      const result = await requestResource('media.manually_handle_media', {
        path: { job_id: choice.jobId },
        body: {
          request_id: crypto.randomUUID(),
          action: 'approve',
          slot: 0,
          candidate_id: choice.id,
          expected_revision: choice.revision
        }
      })

      if (!isCurrent()) {
        return false
      }

      if (result?.id !== choice.jobId || result.complete !== true) {
        throw new Error('Could not verify fullbody acceptance')
      }

      response = await requestResource('companion.get_avatar')
    }

    if (!isCurrent()) {
      return false
    }

    const rawUrl = fullbodyImage(response, avatarId)

    if (!response.is_fullbody_confirmed || assetKey(current.rawUrl) !== assetKey(rawUrl)) {
      throw new Error('Mismatched confirmed fullbody image')
    }

    await applyPortrait(response, isCurrent)

    if (!isCurrent()) {
      return false
    }

    $fullbodyReference.set({
      ...EMPTY_STATE,
      avatarId,
      rawUrl,
      previewUrl: current.previewUrl,
      history: current.history
    })

    return true
  } catch (error) {
    if (!isCurrent()) {
      return false
    }

    log.warn('fullbody-reference', 'Fullbody acceptance did not return a matching identity', error)
    const status = ipcErrorStatus(error)

    const failedMessage = backendDetailMessage(
      error,
      getStrings().settings.persona.fullbodyReference.acceptCandidateFailed
    )

    if (isUncertainMutationIpc(error) || status === 404 || status === 409) {
      const epoch = currentClearEpoch()
      const hydrated = await updateReference(avatarId, { kind: 'load' })
      const latest = $fullbodyReference.get()

      if (!hydrated || epoch !== currentClearEpoch() || latest.avatarId !== avatarId || latest.busy) {
        return false
      }

      if (!latest.candidateId && latest.rawUrl && assetKey(latest.rawUrl) === assetKey(current.rawUrl)) {
        return true
      }

      $fullbodyReference.set({ ...latest, error: 'load', errorMessage: failedMessage })
    } else {
      $fullbodyReference.set({ ...current, busy: false, candidateError: failedMessage })
    }

    return false
  }
}
