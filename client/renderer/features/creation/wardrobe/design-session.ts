import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useCallback, useEffect } from 'react'

import { pickAvatarImage, type PickedImage, resolvePortraitUrl } from '@/features/character'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { captureAuthScope } from '@/shared/lib/authed-api'
import {
  loadCreationDraftImage,
  saveCreationDraftImage,
  subscribeCreationDraftImage
} from '@/shared/lib/creation-draft-image'
import { backendDetailMessage, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { $auth } from '@/shared/store/auth'
import { getStrings } from '@/shared/strings'
import { assetKey } from '@client-shared/asset-url'
import type { WardrobeDesignSessionSnapshot, WardrobeDesignUiSnapshot } from '@ipc/contracts'
import type { ImageReviseMode } from '@protocol'

import type { ApiSchemas } from '../../../../../shared/api.generated'
import { ApiError } from '../../../../../shared/errors'
import { validOutfit } from '../../../../../shared/visual-materials'

import { $outfits, $wardrobeStatus, hydrateWardrobe } from './wardrobe-store'

interface DesignMessage {
  id: number
  role: 'user' | 'system'
  text: string
  imageUrl?: string
  tone?: 'error' | 'info'
}

interface DesignDraft {
  id: string
  previewUrl: string
  sourcePath: string | null
}

interface DesignState {
  messages: DesignMessage[]
  draft: DesignDraft | null
  refImage: PickedImage | null
  stage: 'generating' | 'confirming' | null
  restoringReference: boolean
  resultUnknown: boolean
  inspected: boolean
  previewError: boolean
  lastRequest: { image: PickedImage | null; text: string; mode: ImageReviseMode } | null
  revision: number
  referenceRevision: number
}

const EMPTY_STATE: DesignState = {
  messages: [],
  draft: null,
  refImage: null,
  stage: null,
  restoringReference: false,
  resultUnknown: false,
  inspected: false,
  previewError: false,
  lastRequest: null,
  revision: 0,
  referenceRevision: 0
}

// 在途操作按草稿持有，离页只解除视图回调，结果仍写回原草稿；null 为尚未生成的新设计。
const $sessions = atom<ReadonlyMap<string | null, DesignState>>(new Map())
let nextRevision = 0
let nextMessageId = 0

registerStorageClearHandler(() => {
  $sessions.set(new Map())
  sessionBases.clear()
})

export const $designSessions = $sessions

// 交接基线：新建在途时刻服务端已存在的草稿 ID，用于恢复时关联服务端新出现的草稿。
interface DesignSessionBase {
  knownDraftIds: ReadonlySet<string>
}

const sessionBases = new Map<string | null, DesignSessionBase>()

/** 交接按草稿携带制作对话与待核对状态；草稿图来自服务端明细，参考图另有账户级草稿存储。 */
export function readDesignSessionSnapshot(): WardrobeDesignUiSnapshot {
  const sessions: WardrobeDesignSessionSnapshot[] = []

  const knownDraftIds = $outfits
    .get()
    .filter(outfit => outfit.status === 'draft')
    .map(outfit => outfit.id)

  for (const [sessionId, session] of $sessions.get()) {
    if (session.messages.length > 0 || session.stage || session.resultUnknown) {
      sessions.push({
        sessionId,
        awaitingResult: session.stage !== null || session.resultUnknown,
        messages: session.messages.map(({ role, text, tone }) => ({ role, text, ...(tone ? { tone } : {}) })),
        // 新建在途时记录已知草稿基线；目标窗口据此把服务端新出现的草稿关联回本次创建。
        ...(sessionId === null && (session.stage !== null || session.resultUnknown) ? { knownDraftIds } : {})
      })
    }
  }

  return { sessions }
}

/** 目标窗口的生成请求已随来源窗口销毁，恢复成「结果待核对」而不是允许直接重发。 */
export function applyDesignSessionSnapshot(snapshot: WardrobeDesignUiSnapshot): void {
  const restored = snapshot.sessions.filter(session => session.messages.length > 0 || session.awaitingResult)

  if (restored.length === 0) {
    return
  }

  const sessions = new Map($sessions.get())

  for (const session of restored) {
    sessions.set(session.sessionId, {
      ...readSession(session.sessionId),
      stage: null,
      lastRequest: null,
      previewError: false,
      inspected: false,
      resultUnknown: session.awaitingResult,
      messages: session.messages.map(message => ({ ...message, id: ++nextMessageId })),
      revision: ++nextRevision
    })

    if (session.knownDraftIds) {
      sessionBases.set(session.sessionId, { knownDraftIds: new Set(session.knownDraftIds) })
    }
  }

  $sessions.set(sessions)
}

function readSession(id: string | null): DesignState {
  return $sessions.get().get(id) ?? EMPTY_STATE
}

function updateSession(id: string | null, patch: Partial<DesignState>): void {
  const sessions = new Map($sessions.get())
  sessions.set(id, { ...readSession(id), ...patch })
  $sessions.set(sessions)
}

function push(id: string | null, message: Omit<DesignMessage, 'id'>): void {
  updateSession(id, { messages: [...readSession(id).messages, { ...message, id: ++nextMessageId }] })
}

function isCurrent(id: string | null, revision: number, scope: () => boolean): boolean {
  return scope() && readSession(id).revision === revision
}

function resultUnknown(error: unknown): boolean {
  return isUncertainMutationIpc(error) && !(error instanceof ApiError && error.code === 'generation_failed')
}

// 结果不明时保留所属草稿的提交保护，切换设计不能释放它。
export function useOutfitDesignSession(
  selectedDraftId: string | null,
  onConfirmed: (outfitId: string) => void,
  onDrafted: (outfitId: string, submittedText: string) => void
): {
  messages: DesignMessage[]
  draft: DesignDraft | null
  refImage: PickedImage | null
  busy: boolean
  stage: 'loading' | 'generating' | 'confirming' | null
  resultUnknown: boolean
  inspected: boolean
  previewError: boolean
  lastRequest: DesignState['lastRequest']
  tasks: ReadonlyMap<string | null, 'generating' | 'confirming' | 'unknown'>
  send: (text: string, mode: ImageReviseMode) => void
  adoptImage: (text: string, image: PickedImage) => Promise<void>
  retry: () => void
  confirm: () => Promise<void>
  attachRefImage: () => Promise<void>
  clearRefImage: () => void
  adoptDraft: (id: string, previewUrl: string, sourcePath: string | null) => void
  inspectResult: () => Promise<void>
  finishWaiting: () => void
  restoreReference: () => void
} {
  const sessions = useStore($sessions)
  const state = sessions.get(selectedDraftId) ?? EMPTY_STATE
  const outfits = useStore($outfits)
  const wardrobeStatus = useStore($wardrobeStatus)
  const authKind = useStore($auth).kind
  const begin = useAsyncGuard()

  useEffect(() => {
    if (wardrobeStatus !== 'loaded') {
      return
    }

    const drafts = new Set(outfits.filter(outfit => outfit.status === 'draft').map(outfit => outfit.id))
    const next = new Map($sessions.get())
    let changed = false

    // 新建在途的交接恢复：基线之外出现唯一新草稿时视为本次创建的落库回执，会话迁移到服务端身份。
    const base = sessionBases.get(null)
    const pending = next.get(null)

    if (base && pending && (pending.stage !== null || pending.resultUnknown)) {
      const created = outfits.filter(outfit => outfit.status === 'draft' && !base.knownDraftIds.has(outfit.id))

      if (created.length === 1) {
        const submitted = [...pending.messages].reverse().find(message => message.role === 'user')?.text ?? ''

        sessionBases.delete(null)
        next.set(created[0].id, { ...pending, revision: ++nextRevision })
        next.delete(null)
        changed = true

        if (selectedDraftId === null) {
          onDrafted(created[0].id, submitted)
        }
      }
    } else if (base && (!pending || (!pending.stage && !pending.resultUnknown))) {
      sessionBases.delete(null)
    }

    for (const [id, session] of next) {
      if (id !== null && !session.stage && !drafts.has(id)) {
        next.delete(id)
        changed = true
      }
    }

    if (changed) {
      $sessions.set(next)
    }
  }, [onDrafted, outfits, selectedDraftId, sessions, wardrobeStatus])

  const restoreReference = useCallback((): void => {
    if (selectedDraftId !== null || readSession(null).stage) {
      return
    }

    const scope = captureAuthScope()

    if (!scope) {
      return
    }

    const referenceRevision = ++nextRevision
    updateSession(null, { restoringReference: true, referenceRevision })
    void loadCreationDraftImage('outfit').then(image => {
      if (scope() && readSession(null).referenceRevision === referenceRevision) {
        updateSession(null, { refImage: image, restoringReference: false })
      }
    })
  }, [selectedDraftId])

  useEffect(() => {
    if (authKind === 'authenticated') {
      restoreReference()
    }

    return subscribeCreationDraftImage('outfit', restoreReference)
  }, [authKind, restoreReference])

  const runDesign = useCallback(
    async (text: string, image: PickedImage | null, mode: ImageReviseMode, finished?: PickedImage): Promise<void> => {
      const scope = captureAuthScope()
      const isLive = begin()
      let id = selectedDraftId
      const current = readSession(id)
      const withDraft = current.draft

      if (
        !scope ||
        !isLive() ||
        current.stage ||
        current.restoringReference ||
        current.resultUnknown ||
        (id !== null && !withDraft)
      ) {
        if (finished) {
          throw new Error(getStrings().selfSource.adoptFailed)
        }

        return
      }

      const knownDraftIds =
        id === null
          ? new Set(
              $outfits
                .get()
                .filter(outfit => outfit.status === 'draft')
                .map(outfit => outfit.id)
            )
          : null

      const revision = ++nextRevision
      updateSession(id, {
        revision,
        stage: 'generating',
        resultUnknown: false,
        inspected: false,
        previewError: false,
        lastRequest: null,
        ...(!finished ? { refImage: null, referenceRevision: ++nextRevision } : {})
      })

      if (!finished) {
        push(id, {
          imageUrl: image?.previewUrl,
          role: 'user',
          text: text || getStrings().living.outfit.design.byReference
        })
      }

      try {
        const res = finished
          ? await runAdopt(text, finished, withDraft?.id)
          : withDraft
            ? await runRegenerate(withDraft.id, text, mode)
            : await runCreate(text, image)

        if (scope()) {
          void hydrateWardrobe()
        }

        if (!isCurrent(id, revision, scope)) {
          return
        }

        const rawUrl = res?.fullbody_url || null

        if (
          !validOutfit(res) ||
          res.status !== 'draft' ||
          !rawUrl ||
          (id !== null && res.id !== id) ||
          knownDraftIds?.has(res.id)
        ) {
          throw new Error('invalid outfit response')
        }

        // 先绑定服务端 ID，避免列表先显示新草稿时绕过仍在加载图片的任务。
        if (id === null) {
          void saveCreationDraftImage('outfit', null)
          const next = new Map($sessions.get())
          next.set(res.id, { ...readSession(null), refImage: null })
          next.delete(null)
          $sessions.set(next)
          id = res.id
        }

        if (isLive()) {
          onDrafted(res.id, text)
        }

        const resolved = await resolvePortraitUrl(rawUrl)

        if (!isCurrent(id, revision, scope)) {
          return
        }

        updateSession(id, {
          draft: {
            id: res.id,
            previewUrl: resolved ?? '',
            sourcePath: assetKey(rawUrl)
          },
          previewError: !resolved
        })
        push(id, {
          role: 'system',
          text: !resolved
            ? getStrings().living.outfit.design.previewFailed
            : withDraft && mode === 'edit'
              ? getStrings().living.outfit.design.refined
              : getStrings().living.outfit.design.drafted,
          tone: 'info'
        })
      } catch (err) {
        if (!isCurrent(id, revision, scope)) {
          return
        }

        const timedOut = err instanceof ApiError && err.code === 'timeout'
        const unknown = resultUnknown(err)

        if (unknown && knownDraftIds && id === null) {
          sessionBases.set(null, { knownDraftIds })
        }

        updateSession(id, {
          resultUnknown: unknown,
          inspected: false,
          lastRequest: finished ? null : { image, text, mode }
        })
        push(id, {
          role: 'system',
          text: unknown
            ? getStrings().living.outfit.design.timedOut
            : backendDetailMessage(
                err,
                finished ? getStrings().selfSource.adoptFailed : getStrings().living.outfit.design.generateFailed
              ),
          tone: unknown ? 'info' : 'error'
        })
        log.warn('wardrobe-design', timedOut ? 'generation result timed out' : 'generation failed', err)

        if (finished) {
          throw err
        }
      } finally {
        if (isCurrent(id, revision, scope)) {
          updateSession(id, { stage: null })
        }
      }
    },
    [begin, onDrafted, selectedDraftId]
  )

  const send = useCallback(
    (text: string, mode: ImageReviseMode = 'edit'): void => {
      const current = readSession(selectedDraftId)
      const trimmed = text.trim()

      if (current.previewError || (!current.draft && !trimmed && !current.refImage)) {
        return
      }

      void runDesign(trimmed, current.refImage, current.draft ? mode : 'edit')
    },
    [runDesign, selectedDraftId]
  )

  const retry = useCallback((): void => {
    const { lastRequest } = readSession(selectedDraftId)

    if (lastRequest) {
      void runDesign(lastRequest.text, lastRequest.image, lastRequest.mode)
    }
  }, [runDesign, selectedDraftId])

  const confirm = useCallback(async (): Promise<void> => {
    const scope = captureAuthScope()
    const isLive = begin()
    const id = selectedDraftId
    const current = readSession(id)
    const { draft } = current

    if (!scope || !isLive() || !draft?.previewUrl || current.stage || current.resultUnknown || current.previewError) {
      return
    }

    const revision = ++nextRevision
    updateSession(id, { revision, stage: 'confirming' })

    try {
      const confirmed = await requestResource('companion.post_outfit_confirm', { path: { outfit_id: draft.id } })

      if (!validOutfit(confirmed) || confirmed.id !== draft.id || confirmed.status !== 'ready') {
        throw new Error(getStrings().living.outfit.confirmFailed)
      }

      if (scope()) {
        void hydrateWardrobe()
      }

      if (isCurrent(id, revision, scope)) {
        updateSession(id, { draft: null, messages: [] })

        if (isLive()) {
          onConfirmed(draft.id)
        }
      }
    } catch (err) {
      if (!isCurrent(id, revision, scope)) {
        return
      }

      if (
        resultUnknown(err) &&
        (await hydrateWardrobe()) &&
        isCurrent(id, revision, scope) &&
        $outfits.get().some(item => item.id === draft.id && item.status === 'ready')
      ) {
        updateSession(id, { draft: null, messages: [] })

        if (isLive()) {
          onConfirmed(draft.id)
        }

        return
      }

      if (!isCurrent(id, revision, scope)) {
        return
      }

      push(id, {
        role: 'system',
        text: backendDetailMessage(err, getStrings().living.outfit.confirmFailed),
        tone: 'error'
      })
      updateSession(id, { resultUnknown: resultUnknown(err), inspected: false })
      log.warn('wardrobe-design', 'confirm failed', err)
    } finally {
      if (isCurrent(id, revision, scope)) {
        updateSession(id, { stage: null })
      }
    }
  }, [begin, onConfirmed, selectedDraftId])

  const attachRefImage = useCallback(async (): Promise<void> => {
    const scope = captureAuthScope()
    const isLive = begin()

    if (!scope || selectedDraftId !== null || readSession(null).stage) {
      return
    }

    const referenceRevision = ++nextRevision
    updateSession(null, { referenceRevision, restoringReference: false })
    const picked = await pickAvatarImage(getStrings().living.outfit.design.pickReferenceTitle)

    if (!picked || !scope() || !isLive() || readSession(null).referenceRevision !== referenceRevision) {
      return
    }

    if ('error' in picked) {
      push(null, { role: 'system', text: picked.error, tone: 'error' })

      return
    }

    updateSession(null, { refImage: picked.image })
    void saveCreationDraftImage('outfit', picked.image)
  }, [begin, selectedDraftId])

  const clearRefImage = useCallback((): void => {
    updateSession(null, { referenceRevision: ++nextRevision, restoringReference: false, refImage: null })
    void saveCreationDraftImage('outfit', null)
  }, [])

  const adoptDraft = useCallback((id: string, previewUrl: string, sourcePath: string | null): void => {
    const current = readSession(id)
    const path = sourcePath ? assetKey(sourcePath) : null
    const preview = previewUrl || (current.draft?.sourcePath === path && current.draft.previewUrl) || ''
    const reconciled = current.resultUnknown && path !== null && current.draft?.sourcePath !== path

    if (
      current.stage ||
      (!reconciled &&
        current.draft &&
        current.draft.sourcePath === path &&
        current.draft.previewUrl === preview &&
        current.previewError === !previewUrl)
    ) {
      return
    }

    updateSession(id, {
      draft: { id, previewUrl: preview, sourcePath: path },
      previewError: !previewUrl,
      ...(reconciled ? { resultUnknown: false, inspected: false, lastRequest: null } : {})
    })

    if (current.messages.length === 0) {
      push(id, {
        role: 'system',
        text: previewUrl
          ? getStrings().living.outfit.design.resumeReady
          : getStrings().living.outfit.design.resumePreviewMissing,
        tone: 'info'
      })
    }
  }, [])

  const inspectResult = useCallback(async (): Promise<void> => {
    const scope = captureAuthScope()
    const current = readSession(selectedDraftId)

    if (!scope || !current.resultUnknown || current.stage) {
      return
    }

    updateSession(selectedDraftId, { inspected: false })
    await hydrateWardrobe()

    if (isCurrent(selectedDraftId, current.revision, scope) && $wardrobeStatus.get() === 'loaded') {
      updateSession(selectedDraftId, { inspected: true })
    }
  }, [selectedDraftId])

  const finishWaiting = useCallback((): void => {
    const current = readSession(selectedDraftId)

    if (current.resultUnknown && current.inspected && !current.stage) {
      updateSession(selectedDraftId, {
        revision: ++nextRevision,
        resultUnknown: false,
        inspected: false,
        refImage: current.refImage ?? current.lastRequest?.image ?? null,
        lastRequest: null
      })
    }
  }, [selectedDraftId])

  const tasks = new Map<string | null, 'generating' | 'confirming' | 'unknown'>()

  for (const [id, session] of sessions) {
    if (session.stage || session.resultUnknown) {
      tasks.set(id, session.stage ?? 'unknown')
    }
  }

  return {
    messages: state.messages,
    draft: state.draft,
    refImage: state.refImage,
    busy: Boolean(state.stage) || state.restoringReference,
    stage: state.restoringReference ? 'loading' : state.stage,
    resultUnknown: state.resultUnknown,
    inspected: state.inspected,
    previewError: state.previewError,
    lastRequest: state.lastRequest,
    tasks,
    send,
    adoptImage: (text, image) => runDesign(text.trim(), null, 'regenerate', image),
    retry,
    confirm,
    attachRefImage,
    clearRefImage,
    adoptDraft,
    inspectResult,
    finishWaiting,
    restoreReference
  }
}

async function runCreate(description: string, image: PickedImage | null): Promise<ApiSchemas['OutfitResponse']> {
  return requestResource('companion.post_outfit', {
    body: {
      source: 'generate',
      description: description || undefined,
      image: image?.base64,
      content_type: image?.contentType
    }
  })
}

async function runRegenerate(
  id: string,
  feedback: string,
  mode: ImageReviseMode
): Promise<ApiSchemas['OutfitResponse']> {
  return requestResource('companion.post_outfit_regenerate', {
    path: { outfit_id: id },
    body: { source: 'generate', feedback: feedback || undefined, mode }
  })
}

async function runAdopt(
  description: string,
  image: PickedImage,
  draftId?: string
): Promise<ApiSchemas['OutfitResponse']> {
  const body = { source: 'analysis' as const, image: image.base64, content_type: image.contentType }

  return draftId
    ? requestResource('companion.post_outfit_regenerate', { path: { outfit_id: draftId }, body })
    : requestResource('companion.post_outfit', { body: { ...body, description: description || undefined } })
}
