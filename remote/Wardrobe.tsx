import { IconPlus } from '@tabler/icons-react'
import type { ReactElement } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { ApiInput } from '../shared/api'
import type { ApiSchemas } from '../shared/api.generated'
import { mediaReviewCopy, validOutfitReviews } from '../shared/media-review'
import { validWardrobe } from '../shared/visual-materials'

import { type RemoteApi } from './api'
import { AssetImageError, AssetImageInput, AssetImagePreview, useAssetImage } from './asset-image'
import { AssetResultRecovery, useAssetSubmission } from './asset-submission'
import { AssetCreator } from './AssetCreator'
import { copyPreparedText } from './browser'
import {
  type DrawingCopyStatus,
  type DrawingGuide,
  DrawingInstructions,
  loadDrawingReferences
} from './DrawingInstructions'
import { MediaReviewButton } from './MediaReviewButton'
import { usePageScroll, usePageState } from './page-state'
import { saveWithReadback } from './save-result'
import { requireCurrentRead, useAlive, useTask, useVisiblePolling } from './tasks'
import type { Outfit } from './types'
import {
  AssetSteps,
  Empty,
  focusAfterRender,
  GridSkeleton,
  LibraryCard,
  Media,
  Notice,
  PageHeader,
  RefreshButton
} from './ui'

const CURRENT_OUTFIT = '当前穿着'
const WEAR_OUTFIT = '换上这套'

export function Wardrobe({ api, refresh }: { api: RemoteApi; refresh: number }): ReactElement {
  const { run, runLatest, busy, error } = useTask()
  const alive = useAlive()
  const [outfits, setOutfits] = useState<Outfit[]>([])
  const [currentOutfitId, setCurrentOutfitId] = useState<string | null>(null)
  const [reviewJobs, setReviewJobs] = useState<ApiSchemas['MediaJobView'][]>([])
  const [loaded, setLoaded] = useState(false)
  // 详情与创建视图随组件生命周期，切 tab 或分区即回一级列表。
  const [creating, setCreating] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const revision = useRef(0)

  const load = useCallback(async () => {
    const current = ++revision.current
    const [wardrobe, pendingJobs] = await Promise.all([
      api.invoke('companion.get_outfits'),
      api.invoke('media.get_outfit_review_jobs')
    ])

    if (alive()) {
      requireCurrentRead(current, revision.current)
      if (!validWardrobe(wardrobe) || !validOutfitReviews(pendingJobs)) {
        throw new Error(mediaReviewCopy.zh.invalid)
      }
      setOutfits(wardrobe.outfits)
      setCurrentOutfitId(wardrobe.current_outfit_id)
      setReviewJobs(pendingJobs)
      setLoaded(true)
    }
  }, [api, alive])

  useEffect(() => {
    void runLatest(load)
  }, [load, refresh, runLatest])

  const pending = outfits.some(
    outfit => outfit.description_status === 'pending' || outfit.description_status === 'processing'
  )

  useVisiblePolling(pending, load, runLatest)

  const wear = async (outfitId: string): Promise<void> => {
    const started = revision.current
    const wardrobe = await saveWithReadback({
      write: () => api.invoke('companion.put_current_outfit', { body: { outfit_id: outfitId } }),
      read: () => api.invoke('companion.get_outfits'),
      matches: latest => latest.current_outfit_id === outfitId,
      isCurrent: alive,
      onUnconfirmed: load
    })

    if (!alive()) {
      return
    }
    if (started !== revision.current) {
      await load()
      return
    }

    revision.current++
    setOutfits(wardrobe.outfits)
    setCurrentOutfitId(wardrobe.current_outfit_id)
  }

  const selected = outfits.find(outfit => outfit.id === selectedId)
  usePageScroll(`outfit.${creating ? 'create' : (selected?.id ?? 'list')}`, loaded)

  return (
    <>
      {!creating && !selected ? (
        <>
          <PageHeader plain title="造型" />
          <div className="library-toolbar">
            <button
              className="primary"
              data-create-asset="outfit"
              onClick={() => {
                setCreating(true)
                setSelectedId(null)
              }}
              type="button"
            >
              <IconPlus aria-hidden size={17} />
              新建造型
            </button>
            <RefreshButton busy={busy} label="刷新衣柜" onClick={() => run(load)} />
          </div>
          {loaded && currentOutfitId === null ? <p className="muted">暂无当前穿着</p> : null}
          {reviewJobs.map(job => (
            <section className="card" key={job.id}>
              <p>{job.slots[0]?.error}</p>
              <MediaReviewButton api={api} jobId={job.id} onChanged={load} />
            </section>
          ))}
        </>
      ) : null}
      {creating ? (
        <AssetCreator
          api={api}
          kind="outfit"
          onCheck={load}
          onClose={() => {
            setCreating(false)
            focusAfterRender('[data-create-asset="outfit"]')
          }}
          onCreated={({ kind, value }) => {
            if (kind === 'outfit') {
              revision.current++
              setOutfits(previous =>
                previous.some(outfit => outfit.id === value.id) ? previous : [...previous, value]
              )
              setSelectedId(value.id)
              setCreating(false)
            }
          }}
        />
      ) : null}
      {error ? (
        <Notice error={error}>
          <button disabled={busy} onClick={() => run(load)} type="button">
            刷新衣柜
          </button>
        </Notice>
      ) : null}
      {selected ? (
        <OutfitDetail
          api={api}
          current={selected.id === currentOutfitId}
          key={selected.id}
          onClose={() => {
            setSelectedId(null)
            focusAfterRender(`[data-card-key="outfit-${selected.id}"]`)
          }}
          onRegenerated={updated => {
            if (alive()) {
              revision.current++
              setOutfits(previous => previous.map(outfit => (outfit.id === updated.id ? updated : outfit)))
            }
          }}
          onUpdate={load}
          onWear={wear}
          outfit={selected}
        />
      ) : null}
      {!creating && !selected ? (
        <>
          {!loaded && !outfits.length ? <GridSkeleton /> : null}
          <div className="asset-grid outfits">
            {outfits.map(outfit => {
              const current = outfit.id === currentOutfitId

              return (
                <LibraryCard
                  action={
                    !current && outfit.status === 'ready' && outfit.fullbody_url ? (
                      <button
                        className="outfit-card-wear"
                        disabled={busy}
                        onClick={() => run(() => wear(outfit.id))}
                        type="button"
                      >
                        {WEAR_OUTFIT}
                      </button>
                    ) : undefined
                  }
                  active={current}
                  cardKey={`outfit-${outfit.id}`}
                  coverMark={current ? CURRENT_OUTFIT : undefined}
                  imageAlt={outfit.name}
                  imageUrl={outfit.fullbody_url}
                  key={outfit.id}
                  meta={
                    current
                      ? undefined
                      : outfit.status === 'ready'
                        ? '已入柜'
                        : outfit.status === 'draft'
                          ? '待确认'
                          : '已过期'
                  }
                  onSelect={() => {
                    setSelectedId(outfit.id)
                    setCreating(false)
                  }}
                  title={outfit.name || '新外观'}
                />
              )
            })}
          </div>
          {loaded && outfits.length === 0 && !busy ? (
            <Empty title="为伙伴设计一套新衣服">描述喜欢的颜色和风格，AI 会帮你画出来。</Empty>
          ) : null}
        </>
      ) : null}
    </>
  )
}

function OutfitDetail({
  api,
  current,
  outfit,
  onRegenerated,
  onUpdate,
  onWear,
  onClose
}: {
  api: RemoteApi
  current: boolean
  outfit: Outfit
  onRegenerated: (outfit: Outfit) => void
  onUpdate: () => Promise<void>
  onWear: (id: string) => Promise<void>
  onClose: () => void
}): ReactElement {
  const { run, busy, error } = useTask()
  const alive = useAlive()
  const [feedback, setFeedback] = usePageState(`outfit.${outfit.id}.feedback`, '')
  const { check, clearSubmission, reconciled, submit, submitted } = useAssetSubmission(`outfit.${outfit.id}`, onUpdate)
  const [loadedImage, setLoadedImage] = useState('')
  const upload = useAssetImage(`outfit.${outfit.id}.finished-image`)
  const [showUpload, setShowUpload] = usePageState(`outfit.${outfit.id}.upload-preview`, false, false)
  const [prepared, setPrepared] = usePageState<(DrawingGuide & { inputs: string }) | null>(
    `outfit.${outfit.id}.drawing-guide`,
    null,
    false
  )
  const external = useTask()
  const [copyStatus, setCopyStatus] = useState<DrawingCopyStatus>(null)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const notes = feedback.trim()
  const promptInputs = JSON.stringify([outfit.fullbody_url.split('?')[0], notes])
  const guide = prepared?.inputs === promptInputs ? prepared : null
  const locked = busy || submitted || upload.busy || external.busy
  const canChange = outfit.status === 'draft'
  const showSelected = () => {
    setShowUpload(true)
    requestAnimationFrame(() => previewHeading.current?.focus())
  }
  const prepare = async () => {
    setCopyStatus(null)
    const request = api.invoke('companion.post_outfit_prompt', {
      body: { outfit_id: outfit.id, feedback: notes || undefined }
    })
    const clipboard = copyPreparedText(request.then(value => value.prompt)).catch(() => false)
    const { prompt, references } = await request
    const [images, copied] = await Promise.all([loadDrawingReferences(references), clipboard])
    if (alive()) {
      setPrepared({ prompt, references: images, inputs: promptInputs })
      setCopyStatus(copied ? 'copied' : 'manual')
    }
  }
  const regenerate = (body: ApiInput<'companion.post_outfit_regenerate'>['body']) =>
    submit(
      () => api.invoke('companion.post_outfit_regenerate', { path: { outfit_id: outfit.id }, body }),
      updated => {
        onRegenerated(updated)
        if (alive()) {
          if (body.source === 'generate') {
            setFeedback('')
          } else {
            upload.clear()
            setShowUpload(false)
          }
        }
      }
    )
  const generate = (mode: 'edit' | 'regenerate') =>
    run(() => regenerate({ source: 'generate', feedback: feedback.trim() || undefined, mode }))

  if (canChange && showUpload && upload.image) {
    const selected = upload.image
    return (
      <section className="asset-detail asset-creation-form">
        <button className="back-link asset-back" onClick={onClose} type="button">
          ← 返回
        </button>
        <h1>{outfit.name || '新的造型'}</h1>
        <AssetImagePreview
          disabled={locked}
          heading={previewHeading}
          hint="建议选择人物完整入画的图片。"
          image={selected.url}
          onReplace={upload.pick}
        />
        <AssetImageError error={upload.error} />
        {error ? <Notice>{error}</Notice> : null}
        {submitted && !busy ? (
          <AssetResultRecovery onCheck={() => run(check)} onContinue={clearSubmission} reconciled={reconciled} />
        ) : null}
        <div className="creation-footer asset-creation-actions">
          <button
            className="primary"
            disabled={locked}
            onClick={() =>
              void run(() => regenerate({ source: 'analysis', image: selected.base64, content_type: selected.type }))
            }
            type="button"
          >
            {busy ? '正在上传…' : '预览这套造型'}
          </button>
          <button
            disabled={locked}
            onClick={() => {
              setShowUpload(false)
              focusAfterRender('[data-upload-outfit]')
            }}
            type="button"
          >
            返回调整
          </button>
        </div>
        <AssetImageInput picker={upload} />
      </section>
    )
  }

  return (
    <section className="asset-detail asset-creation-form">
      <button className="back-link" onClick={onClose} type="button">
        ← 返回
      </button>
      <AssetSteps step={outfit.status === 'ready' ? 3 : 2} />
      <div className="card-title">
        <h1>{outfit.name || '新的衣服'}</h1>
        {current ? <span className="muted">{CURRENT_OUTFIT}</span> : null}
      </div>
      {outfit.fullbody_url ? (
        <Media
          onReady={() => setLoadedImage(outfit.fullbody_url)}
          refresh={() => {
            void run(onUpdate)
          }}
          type="image"
          url={outfit.fullbody_url}
        />
      ) : null}
      <p>{outfit.description}</p>
      {outfit.description_error ? <Notice>{outfit.description_error}</Notice> : null}
      {error ? <Notice>{error}</Notice> : null}
      {outfit.status === 'ready' && !current && outfit.fullbody_url ? (
        <button className="primary" disabled={locked} onClick={() => run(() => onWear(outfit.id))} type="button">
          {WEAR_OUTFIT}
        </button>
      ) : null}
      {submitted && !busy ? (
        <AssetResultRecovery onCheck={() => run(check)} onContinue={clearSubmission} reconciled={reconciled} />
      ) : null}
      {outfit.status === 'draft' ? (
        <div className="creation-footer">
          <button
            className="primary full"
            disabled={locked || !outfit.fullbody_url || loadedImage !== outfit.fullbody_url}
            onClick={() =>
              run(async () => {
                await api.invoke('companion.post_outfit_confirm', {
                  path: { outfit_id: outfit.id }
                })
                await onUpdate()
              })
            }
            type="button"
          >
            满意，保存这套衣服
          </button>
        </div>
      ) : null}
      {outfit.status === 'expired' ? <Notice>这套衣服的草稿已过期，请返回衣柜重新设计。</Notice> : null}
      {outfit.status === 'draft' ? (
        <details className="optional-details">
          <summary>调整画面</summary>
          <textarea
            aria-label="想调整哪些细节"
            disabled={locked}
            maxLength={500}
            onChange={event => setFeedback(event.target.value)}
            placeholder="例如：毛衣改成浅绿色，其他部分保持不变"
            rows={3}
            value={feedback}
          />
          <div className="button-row">
            <button disabled={locked || !notes} onClick={() => generate('edit')} type="button">
              按想法修改
            </button>
            <button disabled={locked} onClick={() => generate('regenerate')} type="button">
              重新生成
            </button>
            <button data-upload-outfit disabled={locked} onClick={upload.pick} type="button">
              用已有图片
            </button>
            {upload.image ? (
              <button disabled={locked} onClick={showSelected} type="button">
                继续预览已选图片
              </button>
            ) : null}
          </div>
        </details>
      ) : null}
      <AssetImageError error={upload.error} />
      {canChange ? (
        <details className="optional-details asset-external-guide">
          <summary>用其他工具制作</summary>
          <p className="muted">带上绘图说明和伙伴全身图，画好后回来选图。</p>
          <DrawingInstructions
            beforeCopy={external.error ? <Notice>{external.error}</Notice> : undefined}
            copyStatus={guide ? copyStatus : null}
            disabled={locked}
            guide={guide}
            onCopyStatus={setCopyStatus}
            onPick={upload.pick}
            onPrepare={() => void external.run(prepare)}
            preparing={external.busy}
          />
        </details>
      ) : null}
      <div className="button-row">
        {outfit.description_status === 'failed' ? (
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                await api.invoke('companion.post_retry_outfit_description', {
                  path: { outfit_id: outfit.id }
                })
                await onUpdate()
              })
            }
            type="button"
          >
            重新准备衣服资料
          </button>
        ) : null}
      </div>
      <details className="optional-details">
        <summary>更多操作</summary>
        <div className="button-row">
          <button disabled={busy} onClick={() => run(onUpdate)} type="button">
            刷新结果
          </button>
          <button
            className="danger"
            disabled={busy}
            onClick={() =>
              run(async () => {
                if (
                  !window.confirm(
                    outfit.status === 'draft'
                      ? '放弃这套衣服？制作草稿会被删除。'
                      : '删除这套衣服？影像库中使用这套造型的版本也会移除。'
                  )
                ) {
                  return
                }
                await api.invoke('companion.delete_outfit_route', { path: { outfit_id: outfit.id } })

                if (alive()) {
                  onClose()
                }

                await onUpdate()
              })
            }
            type="button"
          >
            {outfit.status === 'draft' ? '放弃草稿' : '删除'}
          </button>
        </div>
      </details>
      <AssetImageInput onSelected={showSelected} picker={upload} />
    </section>
  )
}
