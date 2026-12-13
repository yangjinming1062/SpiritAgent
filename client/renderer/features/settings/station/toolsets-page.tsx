import { useState } from 'react'

import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { useLocalSearch } from '@/shared/hooks/use-local-search'
import { captureAuthScope } from '@/shared/lib/authed-api'
import {
  Activity,
  Brain,
  Clock,
  Command,
  Cpu,
  Eye,
  FileText,
  Globe,
  type IconComponent,
  Monitor,
  Search,
  Send,
  Terminal,
  Users
} from '@/shared/lib/icons'
import { runnerApi } from '@/shared/platform/desktop'
import { currentAuthSessionId } from '@/shared/store/auth'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { AsyncSection, EmptyState, Pill, SearchField, SettingCard, SettingsSectionIntro, Toggle } from '@/ui'
import { TOOLSET_IDS, type ToolsetId, type ToolsetResult } from '@ipc/contracts'
import { awaitLocalIpc } from '@runtime'

import { APPLY_TIMEOUT_MS, readLocalSettings } from './runner-settings'

const ICONS: Record<ToolsetId, IconComponent> = {
  browser_automation: Globe,
  file_operations: FileText,
  terminal: Terminal,
  code_execution: Command,
  process_management: Cpu,
  memory: Brain,
  web_tools: Search,
  messaging: Send,
  scheduled_tasks: Clock,
  agent_delegation: Users,
  computer_use: Monitor,
  media_analysis: Eye,
  system_awareness: Activity
}

function roster(result: ToolsetResult) {
  if (!result.ok) {
    throw new Error(result.error)
  }

  const rows = result.toolsets

  if (
    !Array.isArray(rows) ||
    rows.length !== TOOLSET_IDS.length ||
    !TOOLSET_IDS.every((id, i) => {
      const row = rows[i]

      return (
        row?.id === id &&
        typeof row.enabled === 'boolean' &&
        Array.isArray(row.toolNames) &&
        row.toolNames.every(name => typeof name === 'string' && name) &&
        new Set(row.toolNames).size === row.toolNames.length
      )
    })
  ) {
    throw new Error('Invalid toolset list')
  }

  return rows
}

export function ToolsetsPage(): React.JSX.Element {
  const t = useStrings()
  const s = t.settings.toolsets

  const loader = useAsyncLoader(() =>
    readLocalSettings(async session => roster(await runnerApi().toolsets.list(session)))
  )

  const search = useLocalSearch()
  const [saving, setSaving] = useState<Partial<Record<ToolsetId, boolean>>>({})
  const toolsets = loader.data ?? []

  const visibleEntries = toolsets.filter(({ id, toolNames }) => {
    const { label, description } = t.toolsets[id]

    return search.matches(id, label, description, ...toolNames)
  })

  // 同时切换不同工具集时，只采纳本次开关的回执。
  const toggle = async (id: ToolsetId, enabled: boolean) => {
    const authSessionId = currentAuthSessionId()
    const current = captureAuthScope()

    if (!authSessionId || !current || saving[id]) {
      return
    }

    setSaving(prev => ({ ...prev, [id]: true }))

    try {
      const result = await awaitLocalIpc(
        runnerApi().toolsets.setEnabled({ authSessionId, id, enabled }),
        APPLY_TIMEOUT_MS
      )

      if (!current()) {
        return
      }

      const item = roster(result).find(row => row.id === id)

      if (!item || item.enabled !== enabled) {
        throw new Error(s.saveFailed)
      }

      loader.setData(previous => previous?.map(row => (row.id === id ? item : row)) ?? null)
    } catch (error) {
      if (current()) {
        notifyError(error, s.saveFailed)
      }
    } finally {
      if (current()) {
        setSaving(prev => ({ ...prev, [id]: false }))
      }
    }
  }

  const hasEntries = visibleEntries.length > 0

  return (
    <div className="space-y-5">
      <SettingsSectionIntro hint={s.intro} title={s.title} />
      <AsyncSection
        error={loader.error}
        errorTitle={s.loadFailed}
        isLoading={loader.isLoading}
        loadingLabel={s.loading}
        onRetry={loader.reload}
      >
        <div className="space-y-3">
          {hasEntries && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Pill tone="primary">{s.enabledCount(toolsets.filter(row => row.enabled).length, toolsets.length)}</Pill>
            </div>
          )}
          <div>
            <SearchField
              ariaLabel={s.search}
              onChange={search.onQueryChange}
              placeholder={s.search}
              value={search.query}
            />
          </div>
        </div>

        {hasEntries ? (
          <div className="flex flex-col gap-3">
            {visibleEntries.map(({ id, enabled, toolNames }) => {
              const Icon = ICONS[id]
              const { label, description } = t.toolsets[id]

              return (
                <SettingCard className="p-4" divided={false} key={id}>
                  <div className="flex items-start gap-3">
                    <Icon className="mt-0.5 size-5 shrink-0 text-muted" />
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-medium text-strong">{label}</div>
                      <div className="mt-1 text-[11px] leading-relaxed text-muted">{description}</div>
                    </div>
                    <Toggle
                      ariaLabel={label}
                      checked={enabled}
                      disabled={saving[id]}
                      onChange={value => void toggle(id, value)}
                    />
                  </div>
                  {toolNames.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1.5 pl-8">
                      {toolNames.map(name => (
                        <span
                          className="max-w-full wrap-anywhere rounded-md border border-line-standard bg-fill-faint px-1.5 py-0.5 font-mono text-[0.65rem] text-muted"
                          key={name}
                        >
                          {name}
                        </span>
                      ))}
                    </div>
                  )}
                </SettingCard>
              )
            })}
          </div>
        ) : (
          <EmptyState description={s.emptyDescription} title={s.emptyTitle} />
        )}
      </AsyncSection>
    </div>
  )
}
