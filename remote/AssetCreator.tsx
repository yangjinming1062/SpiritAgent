import { IconPhotoPlus, IconSparkles } from '@tabler/icons-react'
import type { ReactElement } from 'react'
import { useRef, useState } from 'react'

import { type RemoteApi } from './api'
import { AssetImageError, AssetImageInput, AssetImagePreview, useAssetImage } from './asset-image'
import { AssetResultRecovery, useAssetSubmission } from './asset-submission'
import { copyPreparedText } from './browser'
import {
  type DrawingCopyStatus,
  type DrawingGuide,
  DrawingInstructions,
  loadDrawingReferences
} from './DrawingInstructions'
import { usePageState } from './page-state'
import { useAlive, useTask } from './tasks'
import type { Outfit, Scene } from './types'
import { Notice } from './ui'

type CreatedAsset =
  | { kind: 'scene'; value: Scene; copyStatus?: DrawingCopyStatus; uploadSlot?: string }
  | { kind: 'outfit'; value: Outfit }

type OutfitGuideDraft = DrawingGuide & {
  description: string
  reference: ReturnType<typeof useAssetImage>['image']
}

export function AssetCreator({
  api,
  disabled = false,
  kind,
  onCheck,
  onClose,
  onCreated
}: {
  api: RemoteApi
  disabled?: boolean
  kind: 'scene' | 'outfit'
  onCheck: () => Promise<void>
  onClose: () => void
  onCreated: (created: CreatedAsset) => void
}): ReactElement {
  const alive = useAlive()
  const task = useTask()
  const external = useTask()
  const uploadSlot = `${kind}.finished-image`
  const [description, setDescription] = usePageState(`${kind}.description`, '')
  const reference = useAssetImage(`${kind}.reference-image`)
  const upload = useAssetImage(uploadSlot)
  const [showPreview, setShowPreview] = usePageState(`${kind}.upload-preview`, false, false)
  const [guideDraft, setGuideDraft] = usePageState<OutfitGuideDraft | null>(`${kind}.drawing-guide`, null, false)
  const [guideOpen, setGuideOpen] = usePageState(`${kind}.drawing-guide-open`, false, false)
  const [copyStatus, setCopyStatus] = useState<DrawingCopyStatus>(null)
  const { check, clearSubmission, reconciled, submit, submitted } = useAssetSubmission(kind, onCheck)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const selectFinished = useRef<HTMLButtonElement>(null)
  const scene = kind === 'scene'
  const label = scene ? '环境' : '造型'
  const notes = description.trim()
  const image = reference.image
  const finished = upload.image
  const locked = task.busy || external.busy || submitted || reference.busy || upload.busy
  const previewing = showPreview && finished
  const guide = guideDraft?.description === notes && guideDraft.reference === image ? guideDraft : null
  const canGenerate = scene || Boolean(notes || image)
  const descriptionLabel = scene ? '想去怎样的地方？' : '想给伙伴穿什么？'
  const example = scene ? '例如：午后阳光照进有绿植的书房' : '例如：米白色毛衣搭配浅蓝牛仔裤'

  const showSelected = (): void => {
    setShowPreview(true)
    requestAnimationFrame(() => previewHeading.current?.focus())
  }

  const acceptCreated = (created: CreatedAsset, uploaded: boolean): void => {
    if (!alive()) {
      return
    }
    setDescription('')
    reference.clear()
    if (uploaded) {
      upload.clear()
    }
    setShowPreview(false)
    setGuideDraft(null)
    setGuideOpen(false)
    onCreated(created)
  }

  const create = async (source: 'generate' | 'analysis'): Promise<void> => {
    if (source === 'analysis' && !finished) {
      return
    }
    const finalImage = source === 'analysis' ? finished : null
    const selectedImage = finalImage ?? image
    await submit(
      async (): Promise<CreatedAsset> => {
        if (scene) {
          const value = await api.invoke('companion_scenes.create_scene', {
            body: finalImage
              ? { source: 'analysis', image: finalImage.base64 }
              : { source: 'generate', notes: notes || undefined, image: image?.base64 }
          })
          return { kind: 'scene', value }
        }
        const value = await api.invoke('companion.post_outfit', {
          body: finalImage
            ? {
                source: 'analysis',
                description: notes || undefined,
                image: finalImage.base64,
                content_type: finalImage.type
              }
            : {
                source: 'generate',
                description: notes || undefined,
                image: selectedImage?.base64,
                content_type: selectedImage?.type
              }
        })
        return { kind: 'outfit', value }
      },
      created => acceptCreated(created, finalImage !== null)
    )
  }

  const prepare = async (): Promise<void> => {
    setCopyStatus(null)
    if (scene) {
      let clipboard: Promise<boolean> | undefined
      await submit(
        () => {
          const pending = api.invoke('companion_scenes.post_scene_prompt', {
            body: { notes: notes || undefined, image: image?.base64 }
          })
          clipboard = copyPreparedText(pending.then(value => value.prompt)).catch(() => false)
          return pending
        },
        async value => {
          const copied = await clipboard
          acceptCreated(
            {
              kind: 'scene',
              value,
              copyStatus: copied ? 'copied' : 'manual',
              uploadSlot: finished ? uploadSlot : undefined
            },
            false
          )
        }
      )
      return
    }
    const prepared = api.invoke('companion.post_outfit_prompt', {
      body: { description: notes || undefined, image: image?.base64, content_type: image?.type }
    })
    const clipboard = copyPreparedText(prepared.then(value => value.prompt)).catch(() => false)
    const { prompt, references } = await prepared
    const [images, copied] = await Promise.all([loadDrawingReferences(references), clipboard])
    if (alive()) {
      setGuideDraft({ prompt, references: images, description: notes, reference: image })
      setCopyStatus(copied ? 'copied' : 'manual')
    }
  }

  return (
    <section className="creation-screen asset-creation-form">
      <button className="back-link asset-back" onClick={onClose} type="button">
        ← 返回
      </button>
      <h1>新建{label}</h1>
      {previewing ? (
        <>
          <AssetImagePreview
            disabled={locked}
            heading={previewHeading}
            hint={scene ? '环境会适配为 16∶9 横图。' : '建议选择人物完整入画的图片。'}
            image={finished.url}
            onReplace={upload.pick}
          />
          <AssetImageError error={upload.error} />
        </>
      ) : (
        <>
          <label className="field-label">
            {descriptionLabel}
            <textarea
              disabled={locked}
              maxLength={500}
              onChange={event => setDescription(event.target.value)}
              placeholder={example}
              rows={4}
              value={description}
            />
          </label>
          <details className="optional-details asset-reference-input">
            <summary>{image ? '已添加参考图' : '添加参考图（可选）'}</summary>
            <p className="muted">AI 会参考它重新画。</p>
            {image ? <img alt="绘图参考图" className="reference-image" src={image.url} /> : null}
            <div className="button-row">
              <button disabled={locked} onClick={reference.pick} type="button">
                {image ? '更换参考图' : '选择参考图'}
              </button>
              {image ? (
                <button disabled={locked} onClick={reference.clear} type="button">
                  移除参考图
                </button>
              ) : null}
            </div>
            <AssetImageError error={reference.error} />
          </details>
          <AssetImageError error={upload.error} />
        </>
      )}
      {task.error ? <Notice>{task.error}</Notice> : null}
      {submitted && !task.busy && !external.busy ? (
        <AssetResultRecovery onCheck={() => task.run(check)} onContinue={clearSubmission} reconciled={reconciled} />
      ) : null}
      <div className="creation-footer asset-creation-actions">
        {previewing ? (
          <>
            <button
              className="primary"
              disabled={disabled || locked}
              onClick={() => void task.run(() => create('analysis'))}
              type="button"
            >
              {task.busy ? '正在上传…' : scene ? '上传环境图' : '预览这套造型'}
            </button>
            <button
              disabled={locked}
              onClick={() => {
                setShowPreview(false)
                requestAnimationFrame(() => selectFinished.current?.focus())
              }}
              type="button"
            >
              返回绘图
            </button>
          </>
        ) : (
          <>
            <button
              className="primary"
              disabled={disabled || locked || !canGenerate}
              onClick={() => void task.run(() => create('generate'))}
              type="button"
            >
              <IconSparkles aria-hidden size={18} />
              {task.busy ? '正在提交…' : `生成${label}`}
            </button>
            <button disabled={locked} onClick={upload.pick} ref={selectFinished} type="button">
              <IconPhotoPlus aria-hidden size={18} />
              用已有图片
            </button>
            {finished ? (
              <button
                className="text-button resume-image-preview"
                disabled={locked}
                onClick={showSelected}
                type="button"
              >
                继续预览已选图片
              </button>
            ) : null}
          </>
        )}
      </div>
      {!previewing ? (
        <details
          className="optional-details asset-external-guide"
          onToggle={event => setGuideOpen(event.currentTarget.open)}
          open={guideOpen}
        >
          <summary>用其他工具制作</summary>
          <p className="muted">把绘图说明和所需参考图交给绘图工具，完成后回到这里选图。</p>
          <DrawingInstructions
            beforeCopy={external.error ? <Notice>{external.error}</Notice> : undefined}
            copyStatus={guide ? copyStatus : null}
            disabled={disabled || locked}
            guide={guide}
            onCopyStatus={setCopyStatus}
            onPick={upload.pick}
            onPrepare={canGenerate ? () => void external.run(prepare) : undefined}
            preparing={external.busy}
          />
          {!canGenerate ? <p className="muted">先填写上方的造型想法或添加参考图，即可准备说明。</p> : null}
        </details>
      ) : null}
      <AssetImageInput onSelected={showSelected} picker={upload} />
      <AssetImageInput picker={reference} />
    </section>
  )
}
