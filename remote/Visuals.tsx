import { IconArrowLeft, IconPlayerPlay } from '@tabler/icons-react'
import type { ReactElement } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import type { VisualDetail, VisualItem, VisualJob, VisualJobCommand, VisualMediaKind } from '@protocol'

import { newRequestId } from '../shared/request-id'
import { visualAnalysisControls, visualMaterialCopy } from '../shared/visual-materials'
import {
  activeImageUpgrade,
  isAdvancingVisualState,
  isPendingVisualState,
  latestImageUpgrade,
  showVisualJobRecord,
  VISUAL_LIBRARY_SECTIONS,
  visualJobDiagnostic,
  visualJobStatusKey,
  type VisualLibrarySection
} from '../shared/visuals'

import type { RemoteApi, RemoteGateway } from './api'
import { ApiError, errorText } from './api'
import { AssetResultRecovery, useAssetSubmission } from './asset-submission'
import { useLibraryPages } from './library-pages'
import { usePageScroll, usePageState } from './page-state'
import { VisualVersionPreview } from './ResultPreview'
import { saveWithReadback } from './save-result'
import { requireCurrentRead, useAlive, useTask, useVisiblePolling } from './tasks'
import {
  Empty,
  focusAfterRender,
  GridSkeleton,
  LibraryCard,
  Media,
  Notice,
  PageHeader,
  RefreshButton,
  timestamp,
  videoQueueText
} from './ui'
import { VisualAnalysis } from './VisualAnalysis'
import type { VisualEditor } from './VisualCreate'

const JOB_STATE_TEXT: Record<ReturnType<typeof visualJobStatusKey>, string> = {
  correcting: '正在修正画面',
  rechecking: '正在复查画面',
  receiving: '正在接收原成品',
  reconciling: '正在核对原结果',
  waiting_conditions: '等待制作条件恢复',
  queued: '排队中',
  running: '进行中',
  paused: '已暂停',
  succeeded: '已完成',
  failed: '制作未完成',
  cancelled: '已取消',
  unknown: '状态未知'
}

function durationText(durationMs: number | null): string {
  return durationMs ? `${(durationMs / 1000).toFixed(1)} 秒` : ''
}

const JOB_COMMAND_TEXT: Record<VisualJobCommand, string> = {
  pause: '暂停',
  resume: '继续',
  cancel: '取消'
}

const SECTION_LABELS: Record<VisualLibrarySection, string> = { complete: '照片与视频', sprite: '精灵视频' }

interface VisualFilters {
  query: string
  source: string
  mediaKind: 'all' | VisualMediaKind
}

const EMPTY_FILTERS: VisualFilters = { query: '', source: '', mediaKind: 'all' }

/** 卡片状态标记：只标需要用户知道的身份与待办，至多两个；媒体与来源事实进详情。 */
function cardMarks(row: VisualItem, currentVisualId: string | null, defaultVisualId: string | null): string[] {
  const marks: string[] = []

  if (currentVisualId === row.id) {
    marks.push('当前呈现')
  }

  if (defaultVisualId === row.id) {
    marks.push('默认壁纸')
  }

  if (isPendingVisualState(row.analysis_state)) {
    marks.push('等待分析')
  } else if (!row.auto_playable) {
    marks.push('不参与自动演出')
  }

  return marks.slice(0, 2)
}

function visualJobLabel(job: VisualJob, visualTitle?: string): string {
  if (job.image_upgrade) {
    return '升级成视频'
  }
  if (visualTitle) {
    return visualTitle
  }
  const mediaKind = job.target_kind === 'video' ? '视频' : '图片'
  return job.action_name ? `${job.action_name} · ${mediaKind}` : `${mediaKind}制作`
}

function VisualJobRow({
  api,
  job,
  onChanged,
  visualTitle
}: {
  api: RemoteApi
  job: VisualJob
  onChanged: () => Promise<void>
  visualTitle?: string
}): ReactElement {
  const { run, busy, error } = useTask()
  const queueStatus = job.video_queue ? videoQueueText(job.video_queue) : null
  const statusKey = visualJobStatusKey(job)
  const recovering = statusKey !== job.state
  const status = recovering || !queueStatus ? JOB_STATE_TEXT[statusKey] : queueStatus
  const diagnostic = visualJobDiagnostic(job)

  return (
    <li className="recovery-item">
      <div>
        <strong>{visualJobLabel(job, visualTitle)}</strong>
        <span aria-live="polite" className="pill">
          {status}
        </span>
        {recovering && queueStatus ? <small>{queueStatus}</small> : null}
        <span className="muted">{timestamp(job.updated_at)}</span>
        {diagnostic ? <small>{diagnostic}</small> : null}
        {job.result_visual_id && job.result_version_id ? (
          <VisualVersionPreview
            api={api}
            id={job.result_visual_id}
            label="查看成品"
            versionId={job.result_version_id}
          />
        ) : null}
        {job.result_image_id && job.result_image_version_id && job.result_image_id !== job.result_visual_id ? (
          <VisualVersionPreview
            api={api}
            id={job.result_image_id}
            label="查看已入库的起始图"
            versionId={job.result_image_version_id}
          />
        ) : null}
        {error ? <Notice error={error} /> : null}
      </div>
      {job.commands.map(command => (
        <button
          disabled={busy}
          key={command}
          onClick={() =>
            run(async () => {
              await api.invoke('companion_visuals.command_visual_job', {
                path: { job_id: job.id },
                body: { command }
              })
              await onChanged()
            })
          }
          type="button"
        >
          {JOB_COMMAND_TEXT[command]}
        </button>
      ))}
    </li>
  )
}

function VisualDetailPanel({
  api,
  currentVisualId,
  defaultVisualId,
  onChanged,
  onClose,
  onRefresh,
  visual
}: {
  api: RemoteApi
  currentVisualId: string | null
  defaultVisualId: string | null
  onChanged: () => Promise<void>
  onClose: () => void
  onRefresh: () => Promise<void>
  visual: VisualDetail
}): ReactElement {
  const { run, busy, error } = useTask()
  const [feedback, setFeedback] = usePageState(`visual.${visual.id}.feedback`, '')
  const [upgrade, setUpgrade] = usePageState(`visual.${visual.id}.upgrade.${visual.version}`, {
    description: '',
    requestId: ''
  })
  const alive = useAlive()
  const [showOriginal, setShowOriginal] = useState(Boolean(visual.analysis && !visual.snapshot.source.image_upgrade))
  const [wallpaperNotice, setWallpaperNotice] = useState('')
  const { check, clearSubmission, reconciled, submit, submitted } = useAssetSubmission(`visual.${visual.id}`, onChanged)
  const jobs = visual.jobs
  const pendingAnalysis = isPendingVisualState(visual.analysis?.state)
  const source = visual.snapshot.source
  const upgradeState = visual.image_upgrade_state
  const upgradeJob = upgradeState ? latestImageUpgrade(jobs) : undefined
  const activeUpgrade = Boolean(upgradeJob && activeImageUpgrade(upgradeJob))
  const history = jobs.filter(job => job.id !== upgradeJob?.id)
  const upgraded = Boolean(source.image_upgrade)
  const originalUrl = upgraded ? null : visual.original_url
  const kind = visual.media_kind
  const original = showOriginal && originalUrl ? source : null
  const shownWidth = original?.original_width ?? visual.width
  const shownHeight = original?.original_height ?? visual.height
  const shownDurationMs = original?.original_duration_ms ?? visual.duration_ms
  const defaultWallpaper = defaultVisualId === visual.id
  const canSetDefaultWallpaper =
    !pendingAnalysis &&
    (source.kind === 'scene' || source.kind === 'cinematic') &&
    source.presentation_approved &&
    (upgraded || visual.clip_kind !== 'once')
  const mediaLabel =
    visual.asset_kind === 'actor'
      ? SECTION_LABELS.sprite
      : kind === 'video'
        ? '视频'
        : visual.is_opening_image
          ? '起始图'
          : '图片'

  const submitUpgrade = async () => {
    const requestId = upgrade.requestId || newRequestId()
    setUpgrade({ ...upgrade, requestId })
    await submit(
      () =>
        api.invoke('companion_visuals.upgrade_visual_to_video', {
          path: { visual_id: visual.id },
          body: { request_id: requestId, expected_version: visual.version, description: upgrade.description.trim() }
        }),
      onRefresh
    )
    if (alive()) {
      setUpgrade({ description: '', requestId: '' })
    }
  }

  const changeWallpaper = async (): Promise<void> => {
    setWallpaperNotice('')
    const defaultVisualId = defaultWallpaper ? null : visual.id
    const updated = await saveWithReadback({
      write: () => api.invoke('companion_visuals.put_presentation', { body: { default_visual_id: defaultVisualId } }),
      read: () => api.invoke('companion_visuals.get_presentation', {}),
      matches: latest => latest.default_visual_id === defaultVisualId,
      isCurrent: alive,
      onUnconfirmed: onRefresh
    })

    if (alive()) {
      const outfit = updated.wallpaper_outfit_changed_name
      setWallpaperNotice(
        defaultWallpaper
          ? '默认壁纸已取消。'
          : outfit
            ? `默认壁纸已设置，伙伴已换上「${outfit}」。`
            : '默认壁纸已设置。'
      )
      await onRefresh()
    }
  }

  return (
    <section className="asset-detail">
      <button className="back-link" onClick={onClose} type="button">
        ← 返回
      </button>
      <div className="card-title">
        <h1 tabIndex={-1}>{visual.title || '未命名影像'}</h1>
      </div>
      <Media
        fallbackImageUrl={upgraded ? visual.input_image_url : null}
        refresh={() => {
          void run(onChanged)
        }}
        type={kind}
        url={showOriginal && originalUrl ? originalUrl : visual.media_url}
      />
      <p className="muted">
        {mediaLabel} · {shownWidth} × {shownHeight}
        {upgraded ? (visual.clip_kind === 'once' ? ' · 短片' : ' · 循环') : ''}
        {durationText(shownDurationMs) ? ` · ${durationText(shownDurationMs)}` : ''} · 第 {visual.version} 版
        {currentVisualId === visual.id ? ' · 当前呈现' : ''}
        {defaultVisualId === visual.id ? ' · 默认壁纸' : ''}
      </p>
      {visual.input_image_url && !upgraded ? (
        <details className="optional-details">
          <summary>起始图</summary>
          <Media
            refresh={() => {
              void run(onChanged)
            }}
            type="image"
            url={visual.input_image_url}
          />
        </details>
      ) : null}
      {originalUrl && originalUrl !== visual.media_url && (
        <button aria-pressed={showOriginal} onClick={() => setShowOriginal(value => !value)} type="button">
          {showOriginal ? '查看可呈现版本' : '查看原始文件'}
        </button>
      )}
      {defaultWallpaper || source.kind === 'scene' || source.kind === 'cinematic' ? (
        <section className="card">
          <h3>默认桌面壁纸</h3>
          <p className="muted">
            {canSetDefaultWallpaper || defaultWallpaper
              ? kind === 'image'
                ? '桌面待机时显示这张图片。'
                : '桌面待机时循环播放这段视频。'
              : '影像通过呈现审核并支持持续显示后，即可设为默认壁纸。'}
            {canSetDefaultWallpaper && !defaultWallpaper && source.kind === 'cinematic'
              ? '如果穿着不同，伙伴会换上影像里的造型。'
              : null}
          </p>
          <button
            className={defaultWallpaper ? undefined : 'primary'}
            disabled={busy || (!canSetDefaultWallpaper && !defaultWallpaper)}
            onClick={() => run(changeWallpaper)}
            type="button"
          >
            {defaultWallpaper ? '取消默认壁纸' : '设为默认壁纸'}
          </button>
          <span className="wallpaper-status muted" role="status">
            {wallpaperNotice}
          </span>
        </section>
      ) : null}
      {upgradeState === 'available' && !activeUpgrade ? (
        <details className="optional-details">
          <summary>升级成视频</summary>
          <p className="muted">伙伴会沿用图片里的活动和环境。审核通过后，这份作品会直接播放视频。</p>
          <form
            onSubmit={event => {
              event.preventDefault()
              void run(submitUpgrade)
            }}
          >
            <label>
              想让画面怎么动（选填）
              <textarea
                disabled={busy || submitted}
                maxLength={2000}
                onChange={event => setUpgrade({ description: event.currentTarget.value, requestId: '' })}
                rows={3}
                value={upgrade.description}
              />
            </label>
            <button disabled={busy || submitted} type="submit">
              开始制作视频
            </button>
          </form>
        </details>
      ) : upgradeState === 'analysis_required' ? (
        <p className="muted">完成素材分析与确认后，可以将图片升级成视频。</p>
      ) : null}
      {upgradeJob ? (
        <ul className="visual-list">
          <VisualJobRow api={api} job={upgradeJob} onChanged={onRefresh} />
        </ul>
      ) : null}
      {!activeUpgrade && (!visual.analysis || upgraded) && source.kind !== 'analysis' && (
        <details className="optional-details">
          <summary>重做</summary>
          <p className="muted">
            {upgraded ? '沿用原图作为首帧，可以调整视频里的动作。' : '按原来的素材组合重新制作，可以附上修改要求。'}
          </p>
          <textarea
            aria-label="修改要求"
            disabled={busy || submitted}
            maxLength={2000}
            onChange={event => setFeedback(event.target.value)}
            placeholder={upgraded ? '例如：让动作慢一点' : '例如：背景换成傍晚的光线，动作保持不变'}
            rows={3}
            value={feedback}
          />
          <div className="button-row">
            <button
              disabled={busy || submitted}
              onClick={() =>
                run(async () => {
                  await submit(() =>
                    api.invoke('companion_visuals.regenerate_visual', {
                      path: { visual_id: visual.id },
                      body: {
                        expected_version: visual.version,
                        ...(upgraded
                          ? { video_feedback: feedback.trim() || null }
                          : { feedback: feedback.trim() || null })
                      }
                    })
                  )
                  if (alive()) {
                    setFeedback('')
                  }
                })
              }
              type="button"
            >
              提交重做
            </button>
          </div>
        </details>
      )}
      {!visual.analysis && (
        <section className="card">
          <h3>影像来源</h3>
          {(() => {
            if (source.kind === 'analysis') {
              return (
                <>
                  <p>原始文件：{source.original_filename}</p>
                  <p className="muted">原件完整保留，内容识别、素材关联与呈现资格见下方分析结果。</p>
                </>
              )
            }

            if (source.kind === 'scene') {
              return (
                <dl>
                  <div>
                    <dt>环境</dt>
                    <dd>{source.scene.title || '未命名环境'}</dd>
                  </div>
                </dl>
              )
            }

            return (
              <>
                <dl>
                  <div>
                    <dt>衣柜</dt>
                    <dd>{source.outfit.name || '未命名素材'}</dd>
                  </div>
                  {source.kind === 'cinematic' && (
                    <div>
                      <dt>环境</dt>
                      <dd>{source.scene.title || '未命名环境'}</dd>
                    </div>
                  )}
                  <div>
                    <dt>动作</dt>
                    <dd>
                      {source.action.name}
                      {visual.media_kind === 'video' &&
                        `（${source.action.clip_kind === 'loop' ? '持续动作' : '短动作'}） · ${source.action.duration_seconds} 秒`}
                    </dd>
                  </div>
                </dl>
                {source.action.use_when.length ? (
                  <p className="muted">适用情境：{source.action.use_when.join('、')}</p>
                ) : null}
                {source.requirements ? <p className="prompt-copy">{source.requirements}</p> : null}
              </>
            )
          })()}
        </section>
      )}
      {visual.analysis ? (
        <>
          <p className="muted">
            {visual.auto_playable
              ? visualMaterialCopy.zh.approved
              : visualMaterialCopy.zh[visualAnalysisControls(visual.analysis).status]}
          </p>
          <VisualAnalysis api={api} job={visual.analysis} onChanged={onChanged} visualId={visual.id} />
        </>
      ) : (
        <>
          {visual.description ? (
            <details className="optional-details">
              <summary>描述</summary>
              <p>{visual.description}</p>
            </details>
          ) : null}
          {!pendingAnalysis && !visual.auto_playable ? (
            <div className="muted">
              <p>这个版本已完成并保留，目前不参与常驻轮换或生活演出。你仍可在影像库查看成品与检查记录。</p>
              {visual.snapshot.review_reason ? (
                <details className="optional-details">
                  <summary>内容检查</summary>
                  <p>{visual.snapshot.review_reason}</p>
                </details>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {history.length ? (
        <details className="optional-details">
          <summary>制作记录</summary>
          <ul className="visual-list">
            {history.map(job => (
              <VisualJobRow api={api} job={job} key={job.id} onChanged={onRefresh} />
            ))}
          </ul>
        </details>
      ) : null}
      {visual.original_url ? (
        <button
          disabled={busy}
          onClick={() => {
            if (!window.confirm('删除这份用户上传的影像？')) {
              return
            }
            void run(async () => {
              await api.invoke('companion_visuals.delete_visual', { path: { visual_id: visual.id } })
              onClose()
              await onRefresh()
            })
          }}
          type="button"
        >
          删除这份影像
        </button>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
      {submitted && !busy ? (
        <AssetResultRecovery onCheck={() => run(check)} onContinue={clearSubmission} reconciled={reconciled} />
      ) : null}
    </section>
  )
}

export function VisualJobProgress({
  api,
  initialJob,
  onBack,
  refresh
}: {
  api: RemoteApi
  initialJob: VisualJob
  onBack: () => void
  refresh: number
}): ReactElement {
  const alive = useAlive()
  const { run, runLatest, busy, error } = useTask()
  const [job, setJob] = useState(initialJob)
  usePageScroll(`visuals.job.${initialJob.id}`, true)
  const load = useCallback(async () => {
    const current = await api.invoke('companion_visuals.get_visual_job', { path: { job_id: initialJob.id } })
    if (alive()) {
      setJob(current)
    }
  }, [alive, api, initialJob.id])

  useEffect(() => {
    void runLatest(load)
  }, [load, refresh, runLatest])
  useVisiblePolling(isAdvancingVisualState(job.state), load, runLatest)

  return (
    <>
      <button className="creation-back" onClick={onBack} type="button">
        <IconArrowLeft aria-hidden="true" size={16} />
        返回作品库
      </button>
      <PageHeader plain title="制作进度" />
      {error ? <Notice>{error}</Notice> : null}
      <ul className="visual-list">
        <VisualJobRow api={api} job={job} onChanged={() => runLatest(load)} />
      </ul>
      <RefreshButton busy={busy} label="刷新制作进度" onClick={() => run(load)} />
    </>
  )
}

export function Visuals({
  api,
  gateway,
  initialVisual,
  onBack,
  onDetailClosed,
  onOpenEditor,
  refresh
}: {
  api: RemoteApi
  gateway: RemoteGateway
  initialVisual?: VisualDetail
  onBack: () => void
  onDetailClosed: () => void
  onOpenEditor: (mode: VisualEditor) => void
  refresh: number
}): ReactElement {
  const alive = useAlive()
  const { run, runLatest, busy, error } = useTask()
  const [jobPage, setJobPage] = useState<{ section: VisualLibrarySection; jobs: VisualJob[] } | null>(null)
  const [currentVisualId, setCurrentVisualId] = useState<string | null>(null)
  const markerReads = useRef({ started: 0, applied: 0 })
  const [defaultVisualId, setDefaultVisualId] = useState<string | null>(null)
  // 详情随组件生命周期，切 tab 即回列表；筛选与会话级草稿保留在 usePageState。
  const [selected, setSelected] = useState<VisualDetail | null>(initialVisual ?? null)
  const [section, setSection] = usePageState<VisualLibrarySection>('visuals.section', 'complete')
  const [filters, setFilters] = usePageState<Record<VisualLibrarySection, VisualFilters>>('visuals.filters', {
    complete: EMPTY_FILTERS,
    sprite: EMPTY_FILTERS
  })
  const { query, mediaKind, source } = filters[section]
  const filterKey = JSON.stringify([query, mediaKind, source])
  const extraFilters = Number(Boolean(source)) + Number(section === 'complete' && mediaKind !== 'all')
  const createMode = section === 'sprite' ? 'sprite' : 'create'
  const { rows, hasMore, loaded, read, save } = useLibraryPages<VisualItem>('visuals', filterKey, 30, section)
  const jobs = jobPage?.section === section ? jobPage.jobs : []
  const revision = useRef(0)
  const activeRead = useRef<{
    api: RemoteApi
    section: VisualLibrarySection
    selectedId: string | undefined
    load: (append?: boolean) => Promise<void>
  } | null>(null)
  const selectedId = selected?.id
  usePageScroll(`visuals.${selectedId ?? `list.${section}.${filterKey}`}`, loaded)

  const applyCurrentVisualId = useCallback(
    (request: number, visualId: string | null) => {
      if (alive() && request > markerReads.current.applied) {
        markerReads.current.applied = request
        setCurrentVisualId(visualId)
      }
    },
    [alive]
  )

  useEffect(
    () =>
      gateway.subscribeEvent(event => {
        if (event.type !== 'companion.visual.presentation_updated') {
          return
        }

        const request = ++markerReads.current.started
        void api
          .invoke('companion_visuals.get_presentation_markers')
          .then(result => applyCurrentVisualId(request, result.current_visual_id))
          .catch((failure: unknown) => {
            if (alive() && request === markerReads.current.started) {
              console.warn('影像呈现标识刷新失败', errorText(failure))
            }
          })
      }),
    [alive, api, applyCurrentVisualId, gateway]
  )

  const invalidateRead = (): void => {
    activeRead.current = null
    revision.current++
  }

  const selectDetail = (detail: VisualDetail | null): void => {
    invalidateRead()
    setSelected(detail)
  }

  const patchFilters = (patch: Partial<VisualFilters>): void => {
    const before = filters[section]
    const next = { ...before, ...patch }
    if (next.query === before.query && next.mediaKind === before.mediaKind && next.source === before.source) {
      return
    }
    invalidateRead()
    setFilters(previous => ({ ...previous, [section]: { ...previous[section], ...patch } }))
  }

  const load = useCallback(
    async function loadVisuals(append = false) {
      if (activeRead.current?.load !== loadVisuals) {
        return
      }
      const version = ++revision.current
      const markerRequest = ++markerReads.current.started
      const result = await Promise.all([
        read(append, async (cursor, limit) => {
          const { visuals: rows, next_cursor } = await api.invoke('companion_visuals.list_visuals', {
            query: {
              limit,
              cursor,
              media_kind: section === 'complete' && mediaKind !== 'all' ? mediaKind : undefined,
              query: query.trim() || undefined,
              section,
              source: source.trim() || undefined
            }
          })
          return { rows, next_cursor }
        }),
        api.invoke('companion_visuals.list_visual_jobs', { query: { section } }),
        api.invoke('companion_visuals.get_presentation', {}),
        selectedId
          ? api.invoke('companion_visuals.get_visual', { path: { visual_id: selectedId } }).catch(failure => {
              if (failure instanceof ApiError && failure.status === 404) {
                return null
              }
              throw failure
            })
          : null
      ]).catch(failure => {
        if (!alive() || activeRead.current?.load !== loadVisuals) {
          return null
        }
        requireCurrentRead(version, revision.current)
        throw failure
      })

      if (result && alive() && activeRead.current?.load === loadVisuals) {
        requireCurrentRead(version, revision.current)
        const [list, jobList, presentation, detail] = result
        save(list)
        setJobPage({ section, jobs: jobList.jobs.filter(showVisualJobRecord) })
        applyCurrentVisualId(markerRequest, presentation.current_visual?.id ?? null)
        setDefaultVisualId(presentation.default_visual_id)
        setSelected(previous => (previous?.id === selectedId ? detail : previous))
      }
    },
    [alive, api, applyCurrentVisualId, mediaKind, query, read, save, section, selectedId, source]
  )

  useLayoutEffect(() => {
    activeRead.current = { api, load, section, selectedId }
    return () => {
      activeRead.current = null
    }
  }, [api, load, section, selectedId])

  const readCurrent = useCallback(async () => {
    const current = activeRead.current
    if (current?.api === api) {
      await current.load()
    }
  }, [api])

  // 写入完成后重新读取当前视图，并让在途读取先结束。
  const refreshCurrent = useCallback(async () => {
    if (activeRead.current?.api === api) {
      await runLatest(readCurrent)
    }
  }, [api, readCurrent, runLatest])

  useEffect(() => {
    void refreshCurrent()
  }, [load, refresh, refreshCurrent])

  const producing =
    jobs.some(job => isAdvancingVisualState(job.state)) ||
    rows.some(row => isAdvancingVisualState(row.analysis_state)) ||
    selected?.jobs.some(job => isAdvancingVisualState(job.state)) ||
    isAdvancingVisualState(selected?.analysis?.state)
  useVisiblePolling(producing, readCurrent, runLatest)

  return (
    <>
      {!selected ? (
        <>
          <button className="creation-back" onClick={onBack} type="button">
            <IconArrowLeft aria-hidden="true" size={16} />
            返回创作
          </button>
          <PageHeader plain title="作品库" />
          <div className="button-row visual-library-actions">
            <button
              className="primary"
              data-visual-editor="create"
              onClick={() => onOpenEditor(createMode)}
              type="button"
            >
              {section === 'sprite' ? '制作精灵视频' : '制作影像'}
            </button>
            <button data-visual-editor="upload" onClick={() => onOpenEditor('upload')} type="button">
              上传照片或视频
            </button>
          </div>
          <div className="library-toolbar">
            <input
              aria-label="搜索作品"
              onChange={event => patchFilters({ query: event.target.value })}
              placeholder="搜索作品"
              type="search"
              value={query}
            />
          </div>
          <details className="filter-details">
            <summary>
              筛选{section === 'sprite' ? ` · ${SECTION_LABELS.sprite}` : ''}
              {extraFilters > 0 ? `（${extraFilters}）` : ''}
            </summary>
            <div className="visual-filter-fields">
              <label>
                作品分类
                <select
                  onChange={event => {
                    const next = VISUAL_LIBRARY_SECTIONS.find(item => item === event.currentTarget.value)
                    if (next && next !== section) {
                      invalidateRead()
                      setSection(next)
                    }
                  }}
                  value={section}
                >
                  {VISUAL_LIBRARY_SECTIONS.map(item => (
                    <option key={item} value={item}>
                      {SECTION_LABELS[item]}
                    </option>
                  ))}
                </select>
              </label>
              {section === 'complete' && (
                <label>
                  媒体类型
                  <select
                    onChange={event => {
                      const value = event.currentTarget.value
                      if (value === 'all' || value === 'image' || value === 'video') {
                        patchFilters({ mediaKind: value })
                      }
                    }}
                    value={mediaKind}
                  >
                    <option value="all">全部</option>
                    <option value="image">照片</option>
                    <option value="video">视频</option>
                  </select>
                </label>
              )}
              <label>
                来源素材
                <input
                  onChange={event => patchFilters({ source: event.target.value })}
                  placeholder={section === 'sprite' ? '造型或动作名称' : '造型、环境或动作名称'}
                  type="search"
                  value={source}
                />
              </label>
            </div>
          </details>
          {jobs.length ? (
            <details className="optional-details">
              <summary>制作记录</summary>
              <ul className="visual-list">
                {jobs.map(job => (
                  <VisualJobRow
                    api={api}
                    job={job}
                    key={job.id}
                    onChanged={refreshCurrent}
                    visualTitle={rows.find(row => row.id === (job.target_visual_id ?? job.result_visual_id))?.title}
                  />
                ))}
              </ul>
            </details>
          ) : null}
          {error ? (
            <Notice error={error}>
              <button disabled={busy} onClick={() => run(load)} type="button">
                重试
              </button>
            </Notice>
          ) : null}
          {!loaded && !error ? <GridSkeleton /> : null}
          <div className="asset-grid">
            {rows.map(row => (
              <LibraryCard
                active={currentVisualId === row.id}
                cardKey={`visual-${row.id}`}
                coverMark={
                  row.media_kind === 'video' ? (
                    <>
                      <IconPlayerPlay aria-label="视频" role="img" size={12} />
                      {durationText(row.duration_ms)}
                    </>
                  ) : undefined
                }
                imageAlt={row.title || '影像'}
                imageUrl={row.poster_url || (row.media_kind === 'image' ? row.media_url : '')}
                key={row.id}
                meta={cardMarks(row, currentVisualId, defaultVisualId).join(' · ') || undefined}
                onSelect={() => {
                  const version = revision.current
                  void run(async () => {
                    const detail = await api.invoke('companion_visuals.get_visual', {
                      path: { visual_id: row.id }
                    })
                    if (alive() && revision.current === version) {
                      selectDetail(detail)
                      focusAfterRender('.creation-page h1[tabindex="-1"]')
                    }
                  })
                }}
                title={row.title || '未命名影像'}
              />
            ))}
          </div>
          {loaded && rows.length === 0 && !busy ? (
            query || source || mediaKind !== 'all' ? (
              <Empty title="没有找到匹配的作品">
                <button onClick={() => patchFilters(EMPTY_FILTERS)} type="button">
                  清除筛选
                </button>
              </Empty>
            ) : section === 'sprite' ? (
              <Empty title="还没有精灵视频">使用已有造型和动作制作，或上传透明视频供浮动精灵使用。</Empty>
            ) : (
              <Empty title="还没有照片或视频">描述想做的画面，或上传已有的照片和视频。</Empty>
            )
          ) : null}
          {hasMore ? (
            <button className="load-more" disabled={busy} onClick={() => void run(() => load(true))} type="button">
              更多影像
            </button>
          ) : null}
        </>
      ) : (
        <VisualDetailPanel
          api={api}
          currentVisualId={currentVisualId}
          defaultVisualId={defaultVisualId}
          key={`${selected.id}:${selected.media_kind}`}
          onChanged={load}
          onClose={() => {
            if (activeRead.current?.load === load) {
              selectDetail(null)
              onDetailClosed()
              focusAfterRender(
                rows.some(row => row.id === selected.id)
                  ? `[data-card-key="visual-${selected.id}"]`
                  : '.creation-page h1[tabindex="-1"]'
              )
            }
          }}
          onRefresh={refreshCurrent}
          visual={selected}
        />
      )}
    </>
  )
}
