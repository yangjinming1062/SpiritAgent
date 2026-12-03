import { IconArrowLeft } from '@tabler/icons-react'
import type { ReactElement } from 'react'
import { useEffect, useState } from 'react'

import type { VisualDetail, VisualInterpretation, VisualJob } from '@protocol'

import { composeDescribedInput } from '../shared/described-input'
import { InterpretationGuard } from '../shared/interpretation-guard'
import { newRequestId } from '../shared/request-id'
import {
  isRequestConflictError,
  isStaleDraftError,
  VISUAL_CREATION_INTENTS,
  type VisualCreationIntent,
  type VisualLibrarySection
} from '../shared/visuals'

import { ApiError, type RemoteApi } from './api'
import type { MaterialSection } from './Creation'
import { usePageScroll, usePageState } from './page-state'
import { useAlive, useTask } from './tasks'
import { Notice } from './ui'

const INTENTS = { photo: '照片', video: '视频' } as const

interface Studio {
  description: string
  intent: VisualCreationIntent
  preview: VisualInterpretation | null
  refinement: string
  requestId: string | null
  title: string
  uploadDescription: string
}

export type VisualEditor = 'create' | 'sprite' | 'upload'
export type VisualCreationResult = { kind: 'job'; job: VisualJob } | { kind: 'visual'; visual: VisualDetail }

function initialStudio(section: VisualLibrarySection): Studio {
  return {
    description: '',
    intent: VISUAL_CREATION_INTENTS[section][0],
    preview: null,
    refinement: '',
    requestId: null,
    title: '',
    uploadDescription: ''
  }
}

const interpretation = new InterpretationGuard()

const NEXT_STEP: Record<
  'create_action' | 'create_outfit' | 'create_scene',
  { label: string; section: MaterialSection }
> = {
  create_action: { label: '先创建一个动作', section: 'action' },
  create_outfit: { label: '先准备一套造型', section: 'outfit' },
  create_scene: { label: '先创建一个环境', section: 'scene' }
}

export function VisualCreate({
  api,
  mode,
  onBack,
  onDone,
  onOpenSection,
  onSwitchMode,
  returnTo
}: {
  api: RemoteApi
  mode: VisualEditor
  onBack: () => void
  onDone: (created: VisualCreationResult) => void
  onOpenSection: (section: MaterialSection) => void
  onSwitchMode: (mode: VisualEditor) => void
  returnTo: 'home' | 'visuals'
}): ReactElement {
  const section = mode === 'sprite' ? 'sprite' : 'complete'
  const alive = useAlive()
  const [studio, setStudio] = usePageState<Studio>(`visuals.${section}.studio`, initialStudio(section))
  const [file, setFile] = usePageState<File | null>('visuals.complete.uploadFile', null, false)
  const [previewUrl, setPreviewUrl] = useState('')
  const { run, busy, error } = useTask()
  const title = mode === 'sprite' ? '制作精灵视频' : mode === 'upload' ? '上传照片或视频' : '制作影像'
  usePageScroll(`visuals.editor.${mode}`, true)

  useEffect(() => {
    if (mode !== 'upload' || !file) {
      setPreviewUrl('')
      return
    }
    const url = URL.createObjectURL(file)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file, mode])

  const patch = (value: Partial<Studio>): void => {
    interpretation.revise()
    setStudio(previous => ({ ...previous, ...value }))
  }

  const describe = async (): Promise<void> => {
    const description = composeDescribedInput(studio.description, studio.refinement)
    if (!description) {
      return
    }

    const accept = interpretation.begin()
    try {
      const result: VisualInterpretation = await api.invoke('companion_visuals.interpret_visual', {
        body: { description, intent: studio.intent }
      })
      if (alive() && accept()) {
        patch({ description, preview: result, refinement: '', requestId: null })
      }
    } catch (failure) {
      if (alive() && accept()) {
        throw failure
      }
    }
  }

  const confirm = async (): Promise<void> => {
    const plan = studio.preview
    if (!plan?.draft) {
      return
    }

    // 原受理入口按请求 ID 找回同一工作项，未知时沿用同一草稿和请求身份。
    const request_id = studio.requestId ?? newRequestId()
    patch({ requestId: request_id })
    let job: VisualJob
    try {
      job = await api.invoke('companion_visuals.create_visual', { body: { request_id, draft: plan.draft } })
    } catch (failure) {
      if (alive() && failure instanceof ApiError) {
        if (isStaleDraftError(failure.code) || isRequestConflictError(failure.code)) {
          patch({ preview: null, requestId: null })
        } else if (failure.status !== null && failure.status >= 400 && failure.status < 500 && failure.status !== 408) {
          patch({ requestId: null })
        }
      }
      throw failure
    }

    if (alive()) {
      patch({
        description: '',
        intent: VISUAL_CREATION_INTENTS[section][0],
        preview: null,
        refinement: '',
        requestId: null
      })
      onDone({ kind: 'job', job })
    }
  }

  const upload = async (): Promise<void> => {
    if (!file) {
      return
    }

    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!alive()) {
      return
    }

    const visual = await api.invoke('companion_visuals.upload_visual', {
      body: bytes,
      query: { filename: file.name, title: studio.title, description: studio.uploadDescription }
    })

    if (alive()) {
      setFile(null)
      patch({ title: '', uploadDescription: '' })
      onDone({ kind: 'visual', visual })
    }
  }

  const plan = studio.preview
  const pendingReceipt = Boolean(studio.requestId && plan?.draft)
  const step = plan?.next_step ? NEXT_STEP[plan.next_step] : null

  return (
    <>
      <button className="creation-back" onClick={onBack} type="button">
        <IconArrowLeft aria-hidden="true" size={16} />
        {returnTo === 'home' ? '返回创作' : '返回作品库'}
      </button>
      <h1 tabIndex={-1}>{title}</h1>
      {mode === 'upload' ? (
        <form
          className="card visual-editor"
          onSubmit={event => {
            event.preventDefault()
            void run(upload)
          }}
        >
          <label>
            选择照片或视频
            <input
              accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime,.mov"
              disabled={busy}
              onChange={event => setFile(event.target.files?.[0] ?? null)}
              type="file"
            />
          </label>
          {file && <p className="muted">{file.name}</p>}
          {previewUrl &&
            (file?.type.startsWith('video/') || /\.(mp4|mov|webm)$/i.test(file?.name ?? '') ? (
              <video className="upload-preview" controls src={previewUrl} />
            ) : (
              <img alt={file?.name} className="upload-preview" src={previewUrl} />
            ))}
          <details className="optional-details" open={Boolean(studio.title || studio.uploadDescription) || undefined}>
            <summary>添加标题或说明</summary>
            <label>
              标题
              <input
                disabled={busy}
                maxLength={160}
                onChange={event => patch({ title: event.target.value })}
                value={studio.title}
              />
            </label>
            <label>
              说明
              <textarea
                disabled={busy}
                maxLength={1500}
                onChange={event => patch({ uploadDescription: event.target.value })}
                rows={3}
                value={studio.uploadDescription}
              />
            </label>
          </details>
          {error ? <Notice error={error} /> : null}
          <div className="button-row">
            <button className="primary" disabled={busy || !file} type="submit">
              {busy ? '保存原件中…' : '保存到作品库'}
            </button>
          </div>
        </form>
      ) : (
        <form
          className="card visual-editor"
          onSubmit={event => {
            event.preventDefault()
            void run(plan?.draft ? confirm : describe)
          }}
        >
          {!plan ? (
            <>
              {mode === 'create' ? (
                <fieldset className="intent-row">
                  <legend>想做什么</legend>
                  {VISUAL_CREATION_INTENTS.complete.map(intent => (
                    <label key={intent}>
                      <input
                        checked={studio.intent === intent}
                        disabled={busy}
                        name="visual-intent"
                        onChange={() => patch({ intent })}
                        type="radio"
                      />
                      {INTENTS[intent]}
                    </label>
                  ))}
                </fieldset>
              ) : (
                <p className="muted">为浮动精灵制作一段透明动作。</p>
              )}
              <label>
                描述你想要的画面
                <textarea
                  disabled={busy}
                  onChange={event => patch({ description: event.target.value })}
                  placeholder={
                    mode === 'sprite' ? '例如：轻轻抬头，朝你挥挥手' : '例如：穿着舒适的家居服，在窗边安静地读书'
                  }
                  rows={3}
                  value={studio.description}
                />
              </label>
            </>
          ) : (
            <div aria-live="polite">
              <h2>{plan.feasible ? '制作计划' : '暂时无法制作'}</h2>
              {plan.feasible ? (
                <>
                  <p>
                    <strong>{plan.summary}</strong>
                  </p>
                  <dl>
                    {plan.details.map(item => (
                      <div key={`${item.label}:${item.value}`}>
                        <dt>{item.label}</dt>
                        <dd>{item.value}</dd>
                      </div>
                    ))}
                  </dl>
                  {plan.materials.some(material => material.preview_url) ? (
                    <div className="material-previews">
                      {plan.materials
                        .filter(material => material.preview_url)
                        .map(material => (
                          <figure key={material.id}>
                            <img alt={material.name} src={material.preview_url ?? ''} />
                            <figcaption>{material.name}</figcaption>
                          </figure>
                        ))}
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <p>{plan.reason}</p>
                  {step ? (
                    <button
                      data-creation-material-next
                      disabled={busy}
                      onClick={() => onOpenSection(step.section)}
                      type="button"
                    >
                      {step.label}
                    </button>
                  ) : null}
                </>
              )}
              {pendingReceipt ? (
                !busy && <Notice>上次提交的结果尚未确认。可以核对同一次制作。</Notice>
              ) : (
                <label>
                  还需要补充什么
                  <input
                    disabled={busy}
                    onChange={event => patch({ refinement: event.target.value })}
                    placeholder="例如：光线再柔和一些"
                    value={studio.refinement}
                  />
                </label>
              )}
            </div>
          )}
          {error ? <Notice error={error} /> : null}
          <div className="button-row">
            <button className="primary" disabled={busy || (!plan && !studio.description.trim())} type="submit">
              {busy
                ? plan?.draft
                  ? '正在提交…'
                  : '准备制作计划…'
                : pendingReceipt
                  ? '核对制作结果'
                  : plan?.draft
                    ? '开始制作'
                    : '查看制作计划'}
            </button>
            {plan && !pendingReceipt ? (
              <button
                disabled={busy}
                onClick={() => (studio.refinement.trim() ? void run(describe) : patch({ preview: null }))}
                type="button"
              >
                {studio.refinement.trim() ? '更新制作计划' : '修改描述'}
              </button>
            ) : null}
          </div>
          {!plan && mode === 'create' ? (
            <details className="optional-details visual-editor-options">
              <summary>其他用途</summary>
              <button disabled={busy} onClick={() => onSwitchMode('sprite')} type="button">
                制作精灵视频
              </button>
              <p className="muted">用于浮动精灵。</p>
            </details>
          ) : null}
          {!plan && mode === 'sprite' ? (
            <button
              className="visual-editor-options"
              disabled={busy}
              onClick={() => onSwitchMode('create')}
              type="button"
            >
              制作照片或视频
            </button>
          ) : null}
        </form>
      )}
    </>
  )
}
