import { useStore } from '@nanostores/react'
import type React from 'react'
import { useState } from 'react'

import { useAutoSave } from '@/shared/hooks/use-auto-save'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { Brain, RefreshCw, Sparkles, Thermometer, X } from '@/shared/lib/icons'
import { REASONING_EFFORT_VALUES, resolveReasoningEffort } from '@/shared/lib/reasoning-effort'
import { requestResource } from '@/shared/lib/resource-request'
import { cn } from '@/shared/lib/utils'
import { notify, notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { CapsuleTabs, Slider, Spinner } from '@/ui'

import type { ApiSchemas } from '../../../../shared/api.generated'
import { validCompression, validSessionInfo } from '../../../../shared/message-content'

import { DEFAULT_THRESHOLD, formatTokenNumber, useContextStatus } from './context-progress-bar'
import { useConversationView } from './conversation-view'
import { applyHistoryChange } from './session-history-cache'
import { useIsReadOnlySession } from './use-is-read-only-session'

type SessionSettingsPatch = ApiSchemas['SessionSettingsPatch']
const RESET: SessionSettingsPatch = { temperature: null, context_compression_threshold: null, reasoning_effort: null }

export type ChatParamsTab = 'context' | 'temperature' | 'reasoning'

const TEMPERATURE_PRESETS = [
  { key: 'precise', value: 0.2 },
  { key: 'balanced', value: 0.7 },
  { key: 'divergent', value: 1 }
] as const

function ThresholdBar({
  status,
  disabled,
  onChange
}: {
  status: ReturnType<typeof useContextStatus>
  disabled: boolean
  onChange: (threshold: number) => void
}) {
  const params = useStrings().chat.params
  const pct = Math.round(status.thresholdPct)

  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-line-hairline bg-fill-faint p-2.5">
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-body">
        <span>{params.thresholdSliderHeading}</span>
        <span className="font-mono font-semibold text-strong">{pct}%</span>
      </div>
      <div className="relative flex h-6 items-center">
        <div className="h-2 w-full overflow-hidden rounded-full bg-fill-hover">
          <div
            className={cn('h-full rounded-full transition-[width]', status.barColor)}
            style={{ width: `${status.pct}%` }}
          />
        </div>
        <input
          aria-label={params.thresholdSliderAria}
          aria-valuemin={30}
          aria-valuetext={`${pct}%`}
          className="peer absolute -inset-x-1 h-6 cursor-ew-resize opacity-0 disabled:cursor-default"
          disabled={disabled}
          max={100}
          min={0}
          onChange={e => onChange(Math.max(30, e.currentTarget.valueAsNumber) / 100)}
          step={5}
          title={params.thresholdMarker(pct)}
          type="range"
          value={pct}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute h-4 w-2 -translate-x-1/2 rounded-full border border-line-strong bg-accent shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-accent/50 peer-hover:scale-110 peer-active:scale-125"
          style={{ left: `${pct}%` }}
        />
      </div>
      <div className="flex justify-between text-[10px] text-muted">
        <span>{params.thresholdSliderMin}</span>
        <span>{params.thresholdSliderMax}</span>
      </div>
      <p className="text-[11px] text-muted leading-relaxed">{params.thresholdSliderDescription}</p>
    </div>
  )
}

interface ChatParamsPanelProps {
  activeTab: ChatParamsTab
  onClose?: () => void
  onTabChange: (tab: ChatParamsTab) => void
  sessionId: string | null
}

export function ChatParamsPanel({
  activeTab,
  onClose,
  onTabChange,
  sessionId
}: ChatParamsPanelProps): React.JSX.Element {
  const { controller, eligible } = useConversationView()

  const dict = useStrings()
  const params = dict.chat.params
  const cacheUsage = useStore(controller.$sessionCacheUsage)
  const settings = useStore(controller.$sessionSettings)
  const readOnly = useIsReadOnlySession()
  const canEdit = !!sessionId && eligible && !readOnly
  const [compressing, setCompressing] = useState(false)
  const [draft, setDraft] = useState<SessionSettingsPatch>({})
  const change = (values: SessionSettingsPatch) => setDraft(previous => ({ ...previous, ...values }))
  const temp = draft.temperature ?? settings.temperature ?? 0.7
  const threshold = draft.context_compression_threshold ?? settings.context_compression_threshold ?? DEFAULT_THRESHOLD
  const reasoning = resolveReasoningEffort(draft.reasoning_effort ?? settings.reasoning_effort)
  const contextStatus = useContextStatus(threshold)
  const thresholdPct = Math.round(threshold * 100)
  const tempSemantics = params.temperaturePresets[temp <= 0.35 ? 'precise' : temp <= 0.75 ? 'balanced' : 'divergent']

  async function save(patch: SessionSettingsPatch) {
    if (!sessionId || readOnly || controller.$chatSessionReadOnly.get()) {
      return
    }

    const res = await requestResource('sessions.patch_session', {
      path: { session_id: sessionId },
      body: { settings: patch }
    })

    const applied = res?.info?.settings

    if (
      res?.session_id !== sessionId ||
      !validSessionInfo(res.info) ||
      typeof applied.temperature !== 'number' ||
      !Number.isFinite(applied.temperature) ||
      typeof applied.context_compression_threshold !== 'number' ||
      !Number.isFinite(applied.context_compression_threshold) ||
      typeof applied.reasoning_effort !== 'string' ||
      Object.entries(patch).some(([key, value]) => value !== null && applied[key] !== value)
    ) {
      throw new Error(params.saveFailed)
    }

    if (controller.isCurrent() && controller.$chatSessionId.get() === sessionId) {
      controller.hydrateSessionInfo(res.info)

      if (patch === RESET) {
        notify({ message: params.resetConfirm })
      }
    }

    setDraft(latest => (latest === patch ? {} : latest))
  }

  const { status, retry } = useAutoSave({
    value: Object.keys(draft).length ? draft : null,
    onSave: save,
    onError: error => notifyError(error, params.saveFailed)
  })

  async function handleManualCompress() {
    const current = captureAuthScope()

    if (!canEdit || !sessionId || compressing || !current) {
      return
    }

    const before = controller.historyRevision()
    setCompressing(true)

    try {
      const result = await requestResource('sessions.compress', { path: { session_id: sessionId } })

      if (!current()) {
        return
      }

      if (!validCompression(result, sessionId)) {
        throw new Error(params.manualCompressFailed)
      }

      if (result.compressed) {
        if (controller.historyRevision() === before) {
          applyHistoryChange(controller, result)
        }

        notify({ kind: 'success', message: params.compressSuccessMore(result.replaced_count ?? 0) })
      } else {
        notify({ message: result.reason || params.compressNotNeeded })
      }
    } catch (error) {
      if (current()) {
        notifyError(error, params.manualCompressFailed)
      }
    } finally {
      setCompressing(false)
    }
  }

  return (
    <div className="w-full flex flex-col gap-3 rounded-2xl border border-line-standard bg-[var(--ui-app-bg)] p-3.5 text-left shadow-2xl backdrop-blur-xl animate-in fade-in zoom-in-95 duration-150 select-none">
      <div className="flex items-center justify-between gap-1 border-b border-line-hairline pb-2.5">
        <div className="min-w-0 flex-1 overflow-x-auto">
          <CapsuleTabs
            ariaLabel={params.openPanel}
            onChange={onTabChange}
            options={(['context', 'temperature', 'reasoning'] as const).map(id => ({
              label: params.tabs[id],
              value: id
            }))}
            size="sm"
            value={activeTab}
            variant="segmented"
          />
        </div>
        <div className="shrink-0">
          {onClose && (
            <button
              aria-label={params.closePanel}
              className="flex size-6 items-center justify-center rounded-lg text-faint hover:bg-fill-hover hover:text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent transition cursor-pointer"
              onClick={onClose}
              type="button"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {activeTab === 'context' && (
        <div className="flex flex-col gap-3 animate-in fade-in duration-150">
          <div className="grid grid-cols-3 gap-1.5">
            <div className="flex flex-col gap-0.5 rounded-xl border border-line-hairline bg-fill-faint p-2">
              <span className="text-[10px] text-muted">{params.statsUsed}</span>
              <span className="font-mono text-xs font-semibold text-strong truncate">
                {contextStatus.totalTokens.toLocaleString()}
              </span>
              <span className="text-[10px] text-muted">{params.statsTokens}</span>
            </div>

            <div className="flex flex-col gap-0.5 rounded-xl border border-line-hairline bg-fill-faint p-2">
              <span className="text-[10px] text-muted">{params.statsMax}</span>
              <span className="font-mono text-xs font-semibold text-strong truncate">
                {formatTokenNumber(contextStatus.contextLimit)}
              </span>
              <span className="text-[10px] text-muted">{params.statsTokens}</span>
            </div>

            <div className="flex flex-col gap-0.5 rounded-xl border border-line-hairline bg-fill-faint p-2">
              <span className="text-[10px] text-muted">{params.statsPercent}</span>
              <span className="font-mono text-xs font-semibold text-strong">{contextStatus.pct.toFixed(1)}%</span>
              <span className="text-[10px] text-muted">{params.statsNodeAt(Math.round(thresholdPct))}</span>
            </div>
          </div>

          <div className="flex flex-col gap-1.5 rounded-xl border border-line-hairline bg-fill-faint p-2.5">
            <div className="flex items-center justify-between gap-2 text-[10px] text-muted">
              <span>{params.cacheUsageTitle}</span>
              {cacheUsage && cacheUsage.reported_request_count > 0 && (
                <span className="font-mono text-xs font-semibold text-strong">
                  {cacheUsage.cache_hit_rate === null ? '—' : `${(cacheUsage.cache_hit_rate * 100).toFixed(1)}%`}
                </span>
              )}
            </div>
            {!cacheUsage || cacheUsage.reported_request_count === 0 ? (
              <span className="text-[11px] text-faint">
                {cacheUsage ? params.cacheUsageUnavailable : params.cacheUsagePending}
              </span>
            ) : (
              <>
                <span className="text-[11px] text-body">
                  {params.cacheUsageTokens(
                    cacheUsage.cached_input_tokens?.toLocaleString() ?? '—',
                    cacheUsage.input_tokens?.toLocaleString() ?? '—'
                  )}
                </span>
                {cacheUsage.reported_request_count < cacheUsage.request_count && (
                  <span className="text-[10px] text-muted">{params.cacheUsagePartial}</span>
                )}
              </>
            )}
            {cacheUsage && (
              <span className="text-[10px] text-muted">
                {params.cacheUsageRequests(cacheUsage.reported_request_count, cacheUsage.request_count)}
              </span>
            )}
          </div>

          <ThresholdBar
            disabled={!canEdit}
            onChange={value => change({ context_compression_threshold: value })}
            status={contextStatus}
          />

          <div
            className={cn(
              'flex items-center gap-2 rounded-xl p-2.5 text-xs leading-relaxed border',
              contextStatus.isInactive || contextStatus.isHealthy
                ? 'bg-emerald-500/10 border-emerald-500/20 text-success'
                : contextStatus.isWarning
                  ? 'bg-amber-500/10 border-amber-500/20 text-warning'
                  : 'bg-danger-bg border-danger-line text-danger-fg'
            )}
          >
            <Sparkles className="size-4 shrink-0" />
            <span className="text-[11px]">
              {contextStatus.isInactive || contextStatus.isHealthy
                ? params.statusHealthy
                : contextStatus.isWarning
                  ? params.statusWarning
                  : params.statusCritical}
            </span>
          </div>

          <button
            className={cn(
              'flex items-center justify-center gap-2 w-full rounded-xl py-2 px-3 text-xs font-medium transition cursor-pointer border',
              compressing
                ? 'bg-fill-hover text-muted cursor-wait border-line-standard'
                : 'bg-accent/15 hover:bg-accent/25 text-accent border-accent/30 hover:border-accent/50 shadow-xs'
            )}
            disabled={!canEdit || status === 'saving' || compressing || contextStatus.totalTokens <= 0}
            onClick={() => {
              void handleManualCompress()
            }}
            type="button"
          >
            {compressing ? (
              <>
                <Spinner size="sm" />
                <span>{params.compressing}</span>
              </>
            ) : (
              <>
                <Sparkles className="size-3.5 text-accent" />
                <span>{params.compressAction}</span>
              </>
            )}
          </button>
        </div>
      )}

      {activeTab === 'temperature' && (
        <div className="flex flex-col gap-3 animate-in fade-in duration-150">
          <div className="flex flex-col gap-2 rounded-xl border border-line-hairline bg-fill-faint p-2.5">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-1.5 font-medium text-body">
                <Thermometer className="size-3.5 text-accent" />
                <span>{params.temperatureLabel}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] text-accent font-medium px-1.5 py-0.5 rounded bg-accent/10 border border-accent/20">
                  {tempSemantics}
                </span>
                <span className="font-mono text-xs font-semibold text-strong">{temp.toFixed(2)}</span>
              </div>
            </div>

            <Slider
              ariaLabel={params.temperatureSliderAria}
              disabled={!canEdit}
              max={1}
              min={0}
              onChange={temperature => change({ temperature })}
              value={temp}
            />

            <div className="flex justify-between text-[10px] text-muted select-none">
              <span>{params.temperatureScaleMin}</span>
              <span>{params.temperatureScaleMid}</span>
              <span>{params.temperatureScaleMax}</span>
            </div>

            <div className="grid grid-cols-3 gap-1.5 pt-1">
              {TEMPERATURE_PRESETS.map(preset => {
                const active = temp === preset.value

                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      'flex flex-col items-center py-1.5 px-1 rounded-lg border text-center transition cursor-pointer select-none',
                      active
                        ? 'border-accent bg-accent/15 text-accent shadow-xs'
                        : 'border-line-hairline bg-surface-panel/40 text-muted hover:bg-fill-hover hover:text-strong'
                    )}
                    disabled={!canEdit}
                    key={preset.value}
                    onClick={() => change({ temperature: preset.value })}
                    type="button"
                  >
                    <span className="font-mono text-[11px] font-semibold">{preset.value.toFixed(2)}</span>
                    <span className="text-[10px]">{params.temperaturePresets[preset.key]}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <p className="text-[10px] text-muted px-0.5">{params.temperatureHint}</p>
        </div>
      )}

      {activeTab === 'reasoning' && (
        <div className="flex flex-col gap-3 animate-in fade-in duration-150">
          <div className="flex flex-col gap-2 rounded-xl border border-line-hairline bg-fill-faint p-2.5">
            <div className="flex items-center justify-between text-xs">
              <div className="flex items-center gap-1.5 font-medium text-body">
                <Brain className="size-3.5 text-accent" />
                <span>{params.reasoningLabel}</span>
              </div>
              <span className="font-semibold text-xs text-accent px-1.5 py-0.5 rounded bg-accent/10 border border-accent/20">
                {params.reasoningOptions[reasoning]}
              </span>
            </div>

            <div className="grid grid-cols-4 gap-1 rounded-lg border border-line-hairline bg-fill-hover/50 p-1">
              {REASONING_EFFORT_VALUES.map(value => {
                const active = reasoning === value

                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      'rounded-md py-1.5 text-xs font-medium transition cursor-pointer text-center select-none',
                      active ? 'bg-accent text-on-accent shadow-xs' : 'text-muted hover:bg-fill-hover hover:text-strong'
                    )}
                    disabled={!canEdit}
                    key={value}
                    onClick={() => change({ reasoning_effort: value })}
                    type="button"
                  >
                    {params.reasoningOptions[value]}
                  </button>
                )
              })}
            </div>
          </div>

          <p className="text-[10px] text-muted leading-relaxed px-0.5">{params.reasoningHints[reasoning]}</p>
        </div>
      )}

      {status === 'error' ? (
        <div className="flex items-center justify-between gap-2 text-xs text-danger-fg" role="alert">
          {params.saveFailed}
          <button className="shrink-0 px-2 py-1 underline" onClick={retry} type="button">
            {dict.common.retry}
          </button>
        </div>
      ) : status === 'saving' ? (
        <span className="text-[11px] text-muted" role="status">
          {dict.common.saving}
        </span>
      ) : null}
      <div className="flex items-center justify-between gap-2 border-t border-line-hairline pt-2 text-[11px]">
        <span
          className="min-w-0 flex-1 text-faint flex items-center gap-1.5 select-none"
          title={params.sessionScopeBadgeTitle}
        >
          <span className="size-1.5 shrink-0 rounded-full bg-accent" />
          <span>
            {params.sessionScopeBadge} · {params.scopeNote}
          </span>
        </span>
        <button
          className="flex shrink-0 items-center gap-1 text-[11px] text-muted hover:text-strong transition cursor-pointer"
          disabled={!canEdit}
          onClick={() => setDraft(RESET)}
          title={params.resetButtonTitle}
          type="button"
        >
          <RefreshCw className="size-3" />
          <span>{params.resetButton}</span>
        </button>
      </div>
    </div>
  )
}
