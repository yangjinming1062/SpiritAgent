import { useStore } from '@nanostores/react'
import { useCallback, useMemo, useRef, useState } from 'react'

import {
  $activeAvatarId,
  $portraitHistory,
  $portraitSelectedIdx,
  $portraitUrl,
  $regenFeedback,
  appearanceDrawingInstructions,
  applyPortrait,
  clearPortraitHistory,
  type DrawingInstructions,
  hydratePortraitHistory,
  pickAvatarImage,
  type PickedImage,
  pushPortraitEntry,
  refreshAvatarSeeds,
  selectAvatar,
  selectPortraitEntry
} from '@/features/character'
import { loadCreationDraftImage, saveCreationDraftImage } from '@/shared/lib/creation-draft-image'
import { backendDetailMessage, failureText, ipcErrorStatus } from '@/shared/lib/ipc-error'
import { log } from '@/shared/lib/log'
import { authedResource, requestResource } from '@/shared/lib/resource-request'
import { getStrings } from '@/shared/strings'
import type { HistoryGalleryItem } from '@/ui'

import type { ApiSchemas } from '../../../../shared/api.generated'

import type { Phase } from './back-transition'
import { useRegeneratePortrait } from './use-regenerate-portrait'

type AvatarResponse = Pick<ApiSchemas['AvatarAssetResponse'], 'asset_url' | 'id'>

interface PortraitOptions {
  begin: () => () => boolean
  imageSealed: boolean
  setHint: (hint: string | null) => void
  setPhase: (phase: Phase) => void
  enterVoiceSelection: () => void
}

export type OnboardingPortrait = ReturnType<typeof useOnboardingPortrait>

// 头像预览、身份参考草稿与确认操作归此视图持有，形象资产的正式状态仍归 character。
export function useOnboardingPortrait({ begin, imageSealed, setHint, setPhase, enterVoiceSelection }: PortraitOptions) {
  const activeAvatarId = useStore($activeAvatarId)
  const portraitHistory = useStore($portraitHistory)
  const portraitSelectedIdx = useStore($portraitSelectedIdx)
  const [portraitDirectAdopt, setPortraitDirectAdopt] = useState(false)
  const [sealingPortrait, setSealingPortrait] = useState(false)
  const [selectingPortrait, setSelectingPortrait] = useState(false)
  const sealingRef = useRef(false)
  const historySelection = useRef<symbol | null>(null)
  const uploadBaseline = useRef<string | null>(null)
  const [portraitUrl, setPortraitUrl] = useState<string | null>(null)
  const [portraitPreviewId, setPortraitPreviewId] = useState<string | null>(null)
  const [portraitPanelHint, setPortraitPanelHint] = useState<string | null>(null)
  const [refImage, setRefImage] = useState<PickedImage | null>(null)
  // 构图参考仅用于本次重绘，不进入持久草稿。
  const [presentationRef, setPresentationRef] = useState<PickedImage | null>(null)

  // 失败时保留当前头像：它已持有解析好的字节。
  const applyLocalPortrait = async (
    response: AvatarResponse | null | undefined,
    isLive: () => boolean
  ): Promise<string | null> => {
    const { avatar } = await applyPortrait({ id: response?.id, assetUrl: response?.asset_url }, isLive)

    if (isLive() && avatar) {
      setPortraitUrl(avatar)
      setPortraitPreviewId(response?.id ?? null)
    }

    return avatar
  }

  const updateRefImage = (img: PickedImage | null): void => {
    setRefImage(img)

    if (!img) {
      setPresentationRef(null)
    }

    void saveCreationDraftImage('avatar', img)
  }

  const startAiHatching = async (): Promise<void> => {
    if (imageSealed) {
      return
    }

    const isLive = begin()
    setPhase('hatching')
    setPortraitDirectAdopt(false)
    setPortraitPanelHint(null)
    setHint(null)

    const succeeded = await generateAvatarPortrait()

    if (!isLive() || succeeded === null) {
      return
    }

    // 失败时同样进入确认步骤，由头像面板显示原因。
    setPhase('portrait-avatar')
  }

  // 新建一行 avatar 并经 hook 发布到 $activeAvatarId；微调编辑上一版，重新生成保持种子全量重绘；附参考图时微调不可用。
  const {
    generate: generateAvatarPortrait,
    regenerate: regenerateAvatarPortrait,
    edit: editAvatarPortrait,
    reload: reloadAvatarPortrait,
    busy: generatingPortrait,
    resultUnknown: portraitResultUnknown,
    previewUnavailable: portraitPreviewUnavailable
  } = useRegeneratePortrait({
    refImage,
    presentationRef,
    onRegenerated: ({ avatar, id }) => {
      setPortraitPanelHint(null)
      // 重绘与微调产物按 AI 结果对待，需经确认步骤。
      setPortraitDirectAdopt(false)

      if (avatar) {
        setPortraitUrl(avatar)
        setPortraitPreviewId(id)
      }
    },
    onError: setPortraitPanelHint
  })

  const currentHistoryItems: HistoryGalleryItem[] = useMemo(
    () => portraitHistory.map(e => ({ url: e.portraitUrl })),
    [portraitHistory]
  )

  const onSelectHistoryEntry = useCallback(
    (idx: number) => {
      const avatarId = portraitHistory[idx]?.avatarId

      if (!avatarId) {
        return
      }

      const token = Symbol()
      const mounted = begin()
      const isCurrent = (): boolean => mounted() && historySelection.current === token
      historySelection.current = token
      setSelectingPortrait(true)
      setPortraitPanelHint(null)

      void selectAvatar(avatarId)
        .then(accepted => {
          if (accepted && isCurrent() && !$portraitUrl.get()) {
            setPortraitPanelHint(getStrings().creation.previewFailed)
          }
        })
        .catch(error => {
          if (isCurrent()) {
            setPortraitPanelHint(failureText(error, getStrings().creation.previewFailed))
          }
        })
        .finally(() => {
          if (isCurrent()) {
            const activeId = $activeAvatarId.get()
            const preview = $portraitUrl.get()
            selectPortraitEntry($portraitHistory.get().findIndex(entry => entry.avatarId === activeId))
            setPortraitUrl(preview)
            setPortraitPreviewId(preview ? activeId : null)
            historySelection.current = null
            setSelectingPortrait(false)
          }
        })
    },
    [begin, portraitHistory]
  )

  const pickImage = async (title: string, onPicked: (image: PickedImage) => void): Promise<void> => {
    const isLive = begin()
    const picked = await pickAvatarImage(title)

    if (!isLive() || !picked) {
      return
    }

    if ('error' in picked) {
      setHint(picked.error)

      return
    }

    onPicked(picked.image)
    setHint(null)
  }

  const pickReferenceImage = (): Promise<void> => pickImage('选择一张参考图', updateRefImage)

  const pickPresentationImage = (): Promise<void> => pickImage('选择光线与构图参考图', setPresentationRef)

  const fetchAvatarPrompt = async (): Promise<DrawingInstructions> => {
    const response = await requestResource('companion.post_avatar_prompt', {
      body: { feedback: $regenFeedback.get().trim() || undefined, has_reference: Boolean(refImage) }
    })

    return appearanceDrawingInstructions(response, refImage)
  }

  const adoptAvatarSeed = async (image: PickedImage): Promise<void> => {
    const isLive = begin()
    uploadBaseline.current = $activeAvatarId.get()

    const response = await requestResource('companion.post_avatar_adopt', {
      body: { image: image.base64, content_type: image.contentType }
    })

    if (!isLive()) {
      return
    }

    const avatar = await applyLocalPortrait(response, isLive)

    if (!isLive()) {
      return
    }

    if (!avatar) {
      throw new Error('头像已保存，预览加载失败，请重新加载')
    }

    const avatarId = response.id ?? null

    pushPortraitEntry({ assetUrl: response.asset_url ?? null, avatarId, portraitUrl: avatar })
    $regenFeedback.set('')
    setPresentationRef(null)
    setPortraitPanelHint(null)
    // 自备图即心仪头像，采纳后直接确认。
    setPortraitDirectAdopt(true)
    await sealPortrait(avatarId)
  }

  const checkAvatarUpload = async (): Promise<boolean> => {
    const live = begin()

    try {
      const avatar = await requestResource('companion.get_avatar')

      if (!live() || !avatar.asset_url || avatar.id === uploadBaseline.current) {
        return false
      }

      const preview = await applyLocalPortrait(avatar, live)

      if (!live()) {
        return false
      }

      if (!preview) {
        throw new Error(getStrings().creation.previewFailed)
      }

      pushPortraitEntry({ assetUrl: avatar.asset_url, avatarId: avatar.id, portraitUrl: preview })
      setPortraitPanelHint(null)
      setPortraitDirectAdopt(false)
      setPhase('portrait-avatar')

      return true
    } catch (error) {
      if (ipcErrorStatus(error) === 404) {
        return false
      }

      throw error
    }
  }

  // 确认头像并进入全身阶段；失败落到确认步骤展示原因，可原地重试。
  const sealPortrait = async (expectedAvatarId: string | null = portraitPreviewId): Promise<void> => {
    if (sealingRef.current || historySelection.current !== null || expectedAvatarId === null) {
      return
    }

    const isLive = begin()
    sealingRef.current = true
    setSealingPortrait(true)

    try {
      const result = await authedResource('companion.post_portrait_confirm', {
        body: { expected_avatar_id: expectedAvatarId }
      })

      if (!isLive() || (!result.ok && result.reason === 'unauth')) {
        return
      }

      if (!result.ok) {
        throw result.error
      }
    } catch (error) {
      // 确认失败（如 409 头像已更新或临时文件过期）绝不能推进：退回确认步骤说明原因；onClick 的 void 会吞异常，故这里显式提示。
      if (!isLive()) {
        return
      }

      log.warn('onboarding', 'portrait confirm failed', error)
      setPortraitPanelHint(backendDetailMessage(error, '确认失败，请检查网络后重试'))
      setPhase('portrait-avatar')

      return
    } finally {
      sealingRef.current = false

      if (isLive()) {
        setSealingPortrait(false)
      }
    }

    clearPortraitHistory()
    setPresentationRef(null)
    $regenFeedback.set('')

    setPhase('fullbody-reference')
  }

  // 草稿此前已预览过，继续即确认。
  const continueCurrentPortrait = async (): Promise<void> => {
    setPortraitDirectAdopt(true)
    await sealPortrait()
  }

  const confirmFullbody = async (expectedUrl: string): Promise<void> => {
    if (!activeAvatarId) {
      throw new Error('请先选择头像')
    }

    const isLive = begin()

    await requestResource('companion.post_fullbody_confirm', {
      path: { avatar_id: activeAvatarId },
      body: { expected_url: expectedUrl }
    })

    if (!isLive() || $activeAvatarId.get() !== activeAvatarId) {
      return
    }

    // 后台可能已发布处理后的图片，重新读取当前版本；缓存下载不阻塞后续引导。
    void refreshAvatarSeeds().catch(error => log.warn('onboarding', 'fullbody cache refresh failed', error))
    enterVoiceSelection()
  }

  const restoreReference = async (isLive: () => boolean): Promise<void> => {
    const cached = await loadCreationDraftImage('avatar')

    if (isLive() && cached) {
      setRefImage(cached)
    }
  }

  const restorePortrait = async (
    nextField: 'portrait' | 'fullbody-reference',
    isLive: () => boolean
  ): Promise<Phase> => {
    try {
      if (nextField === 'portrait') {
        await hydratePortraitHistory()
      }

      if (!isLive()) {
        return 'portrait-generate'
      }

      const response = await requestResource('companion.get_avatar')

      if (!isLive()) {
        return 'portrait-generate'
      }

      const avatar = await applyLocalPortrait(response, isLive)

      if (!isLive()) {
        return 'portrait-generate'
      }

      if (nextField === 'fullbody-reference') {
        return 'fullbody-reference'
      }

      if (avatar && response?.id != null) {
        const index = $portraitHistory.get().findIndex(entry => entry.avatarId === response.id)

        if (index >= 0) {
          selectPortraitEntry(index)
        }
      }

      return avatar ? 'portrait-avatar' : 'portrait-generate'
    } catch (error) {
      if (!isLive()) {
        return 'portrait-generate'
      }

      log.warn('onboarding', 'resume portrait failed', error)

      if (nextField === 'fullbody-reference') {
        setPortraitPanelHint('形象恢复失败，请重试')

        return 'portrait-avatar'
      }

      return 'portrait-generate'
    }
  }

  return {
    activeAvatarId,
    portraitSelectedIdx,
    portraitDirectAdopt,
    sealingPortrait,
    portraitUrl,
    portraitPreviewId,
    portraitPanelHint,
    setPortraitPanelHint,
    refImage,
    presentationRef,
    setPresentationRef,
    updateRefImage,
    avatarBusy: generatingPortrait || selectingPortrait,
    portraitResultUnknown,
    portraitPreviewUnavailable,
    startAiHatching,
    currentHistoryItems,
    onSelectHistoryEntry,
    pickReferenceImage,
    pickPresentationImage,
    fetchAvatarPrompt,
    adoptAvatarSeed,
    checkAvatarUpload,
    sealPortrait,
    continueCurrentPortrait,
    confirmFullbody,
    regenerateAvatarPortrait,
    editAvatarPortrait,
    reloadAvatarPortrait,
    restoreReference,
    restorePortrait
  }
}
