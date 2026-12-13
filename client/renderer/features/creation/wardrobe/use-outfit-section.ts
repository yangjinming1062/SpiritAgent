import { useStore } from '@nanostores/react'
import { useEffect, useRef, useState } from 'react'

import {
  appearanceDrawingInstructions,
  type DrawingInstructions,
  type PickedImage,
  resolvePortraitUrl
} from '@/features/character'
import type { LocalSearch } from '@/shared/hooks/use-local-search'
import { requestResource } from '@/shared/lib/resource-request'
import { useStrings } from '@/shared/strings'
import { assetKey } from '@client-shared/asset-url'
import type { ImageReviseMode } from '@protocol'

import { $appearanceUi, selectAppearanceDraft, updateAppearanceUi } from './appearance-ui-state'
import { useOutfitDesignSession } from './design-session'
import { useOutfitLibrary } from './use-outfit-library'
import { hydrateWardrobe } from './wardrobe-store'

/** 造型列表与制作共用的状态、会话与命令；视图只消费返回值。 */
export function useOutfitSection({
  onSelectOutfit,
  search
}: {
  onSelectOutfit: (id: string) => void
  search: LocalSearch
}) {
  const dict = useStrings()
  const t = dict.living.outfit
  const common = dict.common
  const selfSourceDict = dict.selfSource
  const ui = useStore($appearanceUi)
  const { text, draftId } = ui
  // 制作区随组件生命周期；列表位置与未提交文字另行记忆。
  const [designing, setDesigning] = useState(false)
  const library = useOutfitLibrary()
  const { outfits, wardrobeStatus } = library
  const [zoomUrl, setZoomUrl] = useState<string | null>(null)
  const [failedPreview, setFailedPreview] = useState<string | null>(null)
  const [loadedPreview, setLoadedPreview] = useState<string | null>(null)
  const setText = (next: string): void => updateAppearanceUi({ text: next })
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  const visibleOutfits = outfits.filter(outfit => search.matches(outfit.name, outfit.description))

  // 确认入柜后重拉列表——新装转为参考图就绪。
  const session = useOutfitDesignSession(
    draftId,
    id => {
      if ($appearanceUi.get().draftId !== draftId) {
        return
      }

      updateAppearanceUi({
        text: '',
        draftId: null
      })
      setDesigning(false)
      onSelectOutfit(id)
    },
    (id, submittedText) => {
      const current = $appearanceUi.get()
      const draftTexts = { ...current.draftTexts }
      const inputKey = draftId ?? 'new'

      if (draftTexts[inputKey]?.trim() === submittedText) {
        delete draftTexts[inputKey]
      }

      updateAppearanceUi({
        draftTexts,
        ...(current.draftId === draftId
          ? { draftId: id, text: current.text.trim() === submittedText ? '' : current.text }
          : {})
      })
    }
  )

  const currentDraft = session.draft
  const adoptDraft = session.adoptDraft
  const saved = draftId ? outfits.find(item => item.id === draftId) : undefined
  const draftUrl = saved?.status === 'draft' ? saved.fullbody_url : ''
  const [retryImage, setRetryImage] = useState<string | null>(null)
  const draftKey = draftUrl ? assetKey(draftUrl) : null

  const draftLoading =
    saved?.status === 'draft' && (!currentDraft || currentDraft.sourcePath !== draftKey || retryImage === draftUrl)

  useEffect(() => {
    if (draftId === null) {
      return
    }

    if (wardrobeStatus === 'loaded' && !session.busy && saved?.status !== 'draft') {
      updateAppearanceUi({
        draftId: null,
        text: ''
      })
      setDesigning(false)

      if (saved?.status === 'ready') {
        onSelectOutfit(saved.id)
      }

      return
    }

    if (!draftLoading || session.busy || !saved) {
      return
    }

    let stopped = false
    void resolvePortraitUrl(draftUrl, { preferCache: true, reload: retryImage === draftUrl }).then(src => {
      if (!stopped) {
        setRetryImage(null)
        adoptDraft(saved.id, src ?? '', draftKey)
      }
    })

    return () => {
      stopped = true
    }
  }, [
    adoptDraft,
    draftId,
    onSelectOutfit,
    saved,
    draftLoading,
    retryImage,
    draftKey,
    draftUrl,
    session.busy,
    wardrobeStatus
  ])

  useEffect(() => {
    messagesRef.current?.scrollTo?.({ top: messagesRef.current.scrollHeight })
  }, [session.messages])

  const startDesign = (): void => {
    selectAppearanceDraft(null)
    setDesigning(true)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  const previewUrl = session.draft?.previewUrl ?? null
  const previewFailed = session.previewError || Boolean(previewUrl && failedPreview === previewUrl)

  const creationLocked =
    session.busy || session.resultUnknown || previewFailed || draftLoading || (draftId !== null && !currentDraft)

  const latestMessage = session.messages.at(-1)
  const hasInput = !!text.trim() || !!session.refImage

  const viewWardrobe = (): void => {
    if (previewFailed && draftUrl) {
      setFailedPreview(null)
      setRetryImage(draftUrl)
    }

    void hydrateWardrobe()
    setDesigning(false)
  }

  // 首次生成（无草稿）：描述/参考图创建新设计。
  const sendCreation = (): void => {
    // 生成进行中会话内部会拒绝——此时不清空输入，避免丢字。
    if (creationLocked || !hasInput) {
      return
    }

    session.send(text, 'edit')
  }

  // 草稿反馈的两个显式操作（DESIGN「形象获取与确认」）：微调编辑上一版须带反馈，重新生成允许空反馈整体重绘。
  const sendRevise = (mode: ImageReviseMode): void => {
    if (creationLocked || (mode === 'edit' && !text.trim())) {
      return
    }

    session.send(text, mode)
  }

  // 自备图（着装立绘）：有草稿时提示词/采纳都走草稿重绘语境，否则走创建语境。
  const fetchOutfitSelfSourcePrompt = async (): Promise<DrawingInstructions> => {
    const res = await requestResource('companion.post_outfit_prompt', {
      body: session.draft
        ? { outfit_id: session.draft.id, feedback: text.trim() || undefined }
        : {
            description: text.trim() || undefined,
            image: session.refImage?.base64,
            content_type: session.refImage?.contentType
          }
    })

    return appearanceDrawingInstructions(res)
  }

  return {
    adoptOutfitSelfSource: (image: PickedImage) => session.adoptImage(text, image),
    busyId: library.busyId,
    changeOutfit: library.changeOutfit,
    onSelectOutfit,
    common,
    completeDescription: library.completeDescription,
    creationLocked,
    currentOutfitId: library.currentOutfitId,
    designing,
    dict,
    failedPreview,
    fetchOutfitSelfSourcePrompt,
    hasInput,
    inputRef,
    latestMessage,
    libraryRef: library.libraryRef,
    loadedPreview,
    messagesRef,
    previewFailed,
    previewUrl,
    removeOutfit: library.removeOutfit,
    search,
    selfSourceDict,
    sendCreation,
    sendRevise,
    session,
    setDesigning,
    setFailedPreview,
    setLoadedPreview,
    setText,
    setZoomUrl,
    startDesign,
    t,
    text,
    viewWardrobe,
    visibleOutfits,
    wardrobeStatus,
    zoomUrl
  }
}

export type OutfitSectionModel = ReturnType<typeof useOutfitSection>
