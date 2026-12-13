import { useStore } from '@nanostores/react'
import { useRef, useState } from 'react'

import {
  $activeAvatarId,
  $portraitUrl,
  $regenFeedback,
  appearanceDrawingInstructions,
  applyPortrait,
  pickAvatarImage,
  type PickedImage,
  selectAvatar,
  validAvatar
} from '@/features/character'
import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { loadCreationDraftImage, saveCreationDraftImage } from '@/shared/lib/creation-draft-image'
import { backendDetailMessage, ipcErrorStatus, isUncertainMutationIpc } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { authedResource, requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'
import type { AvatarAppearance } from '@protocol'

import { type Phase, validOnboardingState } from './stage'

type Live = () => boolean
type Action = 'generate' | 'regenerate' | 'edit' | 'reload' | 'select' | 'confirm' | 'pick'
type Issue = { kind: 'unknown' | 'preview' | 'error'; message: string }
type Preview = { url: string; id: string; revision: number }

type PortraitEntry = Pick<AvatarAppearance, 'asset_url' | 'id'>
const HISTORY_LIMIT = 20

async function readPortraitHistory(): Promise<PortraitEntry[]> {
  const { history } = await requestResource('companion.get_avatar_history')

  if (
    !Array.isArray(history) ||
    history.length > HISTORY_LIMIT ||
    !history.every(validAvatar) ||
    new Set(history.map(item => item.id)).size !== history.length
  ) {
    throw new Error('Invalid avatar history')
  }

  return history.toReversed().map(({ id, asset_url }) => ({ id, asset_url }))
}

export type OnboardingPortrait = ReturnType<typeof useOnboardingPortrait>

async function confirmPortrait(id: string, live: Live) {
  const result = await authedResource('companion.post_portrait_confirm', { body: { expected_avatar_id: id } })

  if (!live() || (result.ok && result.value?.ok === true)) {
    return
  }

  if (!result.ok && result.reason === 'err' && !isUncertainMutationIpc(result.error)) {
    throw result.error
  }

  const [state, avatar] = await Promise.all([
    requestResource('onboarding.get_onboarding'),
    requestResource('companion.get_avatar')
  ])

  if (
    !validOnboardingState(state) ||
    state.next_field !== 'fullbody-reference' ||
    !validAvatar(avatar) ||
    avatar.id !== id
  ) {
    throw new Error('Portrait confirmation could not be verified')
  }
}

export function useOnboardingPortrait(begin: () => Live, setPhase: (phase: Phase) => void) {
  const activeAvatarId = useStore($activeAvatarId)
  const [resumeHistory, setResumeHistory] = useState(false)
  const history = useAsyncLoader(resumeHistory ? readPortraitHistory : null)
  const [recent, setRecent] = useState<PortraitEntry[]>([])
  // 恢复过程中仍可生成新头像。迟到的目录不能替换刚生成的版本。
  const known = new Set(recent.map(item => item.id))
  const entries = [...(history.data ?? []).filter(item => !known.has(item.id)), ...recent].slice(-HISTORY_LIMIT)
  const [direct, setDirect] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [issue, setIssue] = useState<Issue | null>(null)
  const [action, setAction] = useState<Action | null>(null)
  const [refImage, setRefImage] = useState<PickedImage | null>(null)
  const [presentationRef, setPresentationRef] = useState<PickedImage | null>(null)
  const running = useRef(false)
  const uploadBaseline = useRef<string | null>(null)
  const reloadRequired = issue?.kind === 'unknown' || issue?.kind === 'preview'

  const updateRefImage = (image: PickedImage | null) => {
    setRefImage(image)
    setPresentationRef(null)
    void saveCreationDraftImage('avatar', image)
  }

  function showPreview(id: string, url: string) {
    setPreview(previous => ({ id, url, revision: (previous?.revision ?? 0) + 1 }))
    setIssue(null)
  }

  async function apply(response: AvatarAppearance, live: Live, source: 'new' | 'restore' | 'reload' = 'new') {
    const url = await applyPortrait(response, live, source === 'reload')

    if (!live() || !url) {
      return false
    }

    showPreview(response.id, url)

    if (source !== 'restore') {
      const { id, asset_url } = response
      setRecent(previous => [...previous.filter(item => item.id !== id), { id, asset_url }].slice(-HISTORY_LIMIT))
    }

    return true
  }

  async function run(mode: Action, work: (live: Live) => Promise<void>) {
    const live = begin()

    if (!live() || running.current || (reloadRequired && mode !== 'reload')) {
      return
    }

    running.current = true
    setAction(mode)

    try {
      await work(live)
    } catch (error) {
      if (!live()) {
        return
      }

      const t = getStrings().onboarding

      if (mode === 'reload' && ipcErrorStatus(error) === 404) {
        setPreview(null)
        setIssue({ kind: 'error', message: t.noPortrait })
      } else {
        log.warn('onboarding', `Portrait ${mode} failed`, error)
        const creating = mode === 'generate' || mode === 'regenerate' || mode === 'edit'
        const unknown = (creating && isUncertainMutationIpc(error)) || (mode === 'reload' && reloadRequired)
        setIssue(
          unknown
            ? { kind: 'unknown', message: t.portraitUnknown }
            : { kind: 'error', message: backendDetailMessage(error, t.portraitFailed) }
        )
      }

      setPhase('portrait-avatar')
    } finally {
      running.current = false

      if (live()) {
        setAction(null)
      }
    }
  }

  async function generate(mode: 'generate' | 'regenerate' | 'edit' | 'reload') {
    const draft = $regenFeedback.get()
    const feedback = draft.trim() || undefined

    if (mode === 'edit' && (!feedback || refImage)) {
      return
    }

    await run(mode, async live => {
      const first = mode === 'generate'

      if (first) {
        setPhase('hatching')
      }

      const secondary = !first && presentationRef

      const response =
        mode === 'reload'
          ? await requestResource('companion.get_avatar')
          : await requestResource('companion.post_avatar', {
              body: refImage
                ? {
                    source: 'reference',
                    content_type: refImage.contentType,
                    image: refImage.base64,
                    description: feedback,
                    ...(secondary && {
                      presentation_content_type: secondary.contentType,
                      presentation_image: secondary.base64
                    })
                  }
                : { source: 'generate', feedback, ...(!first && { mode }) }
            })

      if (!live()) {
        return
      }

      const ready = await apply(response, live, mode === 'reload' ? 'reload' : 'new')

      if (!live()) {
        return
      }

      if (!ready) {
        setIssue({ kind: 'preview', message: getStrings().onboarding.portraitSaved })
      } else if (mode !== 'reload' && draft === $regenFeedback.get()) {
        $regenFeedback.set('')
      }

      setDirect(false)
      setPhase('portrait-avatar')
    })
  }

  function choose(id: string) {
    void run('select', async live => {
      const accepted = await selectAvatar(id)

      if (!live()) {
        return
      }

      const url = $portraitUrl.get()

      if (!accepted || !url) {
        setIssue({ kind: 'preview', message: getStrings().creation.previewFailed })

        return
      }

      showPreview(id, url)
      setDirect(false)
    })
  }

  function pick(composition = false) {
    return run('pick', async live => {
      const t = getStrings().onboarding
      const picked = await pickAvatarImage(composition ? t.compositionReferenceAlt : t.referenceAlt)

      if (!live() || !picked) {
        return
      }

      if ('error' in picked) {
        setIssue({ kind: 'error', message: picked.error })

        return
      }

      if (composition) {
        setPresentationRef(picked.image)
      } else {
        updateRefImage(picked.image)
      }

      setIssue(null)
    })
  }

  async function fetchAvatarPrompt() {
    const response = await requestResource('companion.post_avatar_prompt', {
      body: { feedback: $regenFeedback.get().trim() || undefined, has_reference: Boolean(refImage) }
    })

    return appearanceDrawingInstructions(response, refImage)
  }

  async function seal(skipReview = false, id = preview?.id) {
    if (!id || id !== $activeAvatarId.get()) {
      setIssue({ kind: 'error', message: getStrings().onboarding.portraitRequired })

      return
    }

    await run('confirm', async live => {
      await confirmPortrait(id, live)

      if (!live()) {
        return
      }

      if (id !== $activeAvatarId.get()) {
        throw new Error('Active portrait changed')
      }

      setResumeHistory(false)
      setRecent([])
      setPresentationRef(null)
      $regenFeedback.set('')
      setDirect(skipReview)
      setIssue(null)
      setPhase('fullbody-reference')
    })
  }

  async function adoptAvatarSeed(image: PickedImage) {
    const live = begin()
    uploadBaseline.current = $activeAvatarId.get()

    const response = await requestResource('companion.post_avatar_adopt', {
      body: { image: image.base64, content_type: image.contentType }
    })

    if (!live()) {
      return
    }

    if (!(await apply(response, live))) {
      throw new Error(getStrings().onboarding.portraitSaved)
    }

    await seal(true, response.id)
  }

  async function checkAvatarUpload() {
    const live = begin()
    const result = await authedResource('companion.get_avatar')

    if (!live() || (!result.ok && result.reason === 'unauth')) {
      return false
    }

    if (!result.ok) {
      if (ipcErrorStatus(result.error) === 404) {
        return false
      }

      throw result.error
    }

    const avatar = result.value

    if (!avatar || !validAvatar(avatar)) {
      throw new Error(getStrings().creation.previewFailed)
    }

    if (avatar.id === uploadBaseline.current) {
      return false
    }

    if (!(await apply(avatar, live))) {
      throw new Error(getStrings().creation.previewFailed)
    }

    setDirect(false)
    setPhase('portrait-avatar')

    return true
  }

  async function restoreReference(live: Live) {
    const cached = await loadCreationDraftImage('avatar')

    if (live() && cached) {
      setRefImage(cached)
    }
  }

  async function restorePortrait(next: 'portrait' | 'fullbody-reference', live: Live): Promise<Phase> {
    if (next === 'portrait') {
      setResumeHistory(true)
    }

    if (!live()) {
      return next
    }

    const result = await authedResource('companion.get_avatar')

    if (!live() || (!result.ok && result.reason === 'unauth')) {
      return next
    }

    if (!result.ok) {
      if (next === 'portrait' && ipcErrorStatus(result.error) === 404) {
        return 'portrait'
      }

      throw result.error
    }

    const avatar = result.value

    if (!avatar || !(await apply(avatar, live, 'restore'))) {
      throw new Error(getStrings().onboarding.portraitSaved)
    }

    if (next === 'fullbody-reference') {
      return next
    }

    return 'portrait-avatar'
  }

  return {
    activeAvatarId,
    direct,
    preview,
    issue,
    action,
    refImage,
    presentationRef,
    setPresentationRef,
    updateRefImage,
    reloadRequired,
    generate,
    entries,
    historyError: history.error,
    retryHistory: history.reload,
    choose,
    pick,
    fetchAvatarPrompt,
    adoptAvatarSeed,
    checkAvatarUpload,
    seal,
    restoreReference,
    restorePortrait
  }
}
