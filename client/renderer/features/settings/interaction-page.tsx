import { useStore } from '@nanostores/react'
import type React from 'react'
import { useState } from 'react'

import {
  $responsePreference,
  $userPreferredTier,
  DISTURBANCE_TIERS,
  type ResponsePreference,
  selectDisturbanceTier,
  setResponsePreference
} from '@/features/character'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { selectByArrow } from '@/shared/lib/focus-cycle'
import { triggerHaptic } from '@/shared/lib/haptics'
import { Check } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { saveSpiritAgentConfig, useRecordingLimit } from '@/shared/spiritagent'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { CapsuleTabs, HINT_TEXT, PanelSelect, SECTION_TITLE, SettingCard, SettingRow, SettingsSectionIntro } from '@/ui'

const RECORDING_OPTIONS = [15, 30, 60, 120, 300] as const

export function InteractionPage({ part = 'companionship' }: { part?: 'companionship' | 'voice' }): React.ReactElement {
  const dict = useStrings()
  const t = dict.settings.interaction

  const tier = useStore($userPreferredTier)
  const responsePreference = useStore($responsePreference)

  const limit = useRecordingLimit(part === 'voice')
  const [saving, setSaving] = useState(false)

  const recordingOptions = Array.from(new Set([...RECORDING_OPTIONS, limit.seconds]))
    .sort((a, b) => a - b)
    .map(sec => ({ value: String(sec), label: `${sec} ${t.recordingSecondsSuffix}` }))

  async function saveLimit(value: string) {
    const current = captureAuthScope()

    if (!current || saving) {
      return
    }

    setSaving(true)

    try {
      await saveSpiritAgentConfig({ voice: { max_recording_seconds: Number(value) } })

      if (current()) {
        triggerHaptic('success')
      }
    } catch (error) {
      if (current()) {
        notifyError(error, t.recordingSaveFailed)
        limit.retry()
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <SettingsSectionIntro
        hint={part === 'companionship' ? t.intro : t.voiceIntro}
        title={part === 'companionship' ? t.title : t.voiceHeading}
      />

      {part === 'voice' ? (
        <section>
          <SettingCard>
            <SettingRow description={t.responsePreferenceDesc} label={t.responsePreference} stacked>
              <div className="max-w-xs">
                <CapsuleTabs<ResponsePreference>
                  onChange={setResponsePreference}
                  options={[
                    { value: 'text', label: t.responsePreferenceText },
                    { value: 'voice', label: t.responsePreferenceVoice }
                  ]}
                  value={responsePreference}
                  variant="segmented"
                />
              </div>
            </SettingRow>
            <SettingRow
              description={
                limit.failed ? (
                  <span className="text-danger-fg" role="alert">
                    {t.recordingLoadFailed}{' '}
                    <button className="underline text-accent" onClick={limit.retry} type="button">
                      {dict.common.retry}
                    </button>
                  </span>
                ) : (
                  t.recordingDesc
                )
              }
              label={t.recording}
            >
              <PanelSelect
                ariaLabel={t.recording}
                disabled={saving || limit.loading || limit.failed}
                onChange={v => void saveLimit(v)}
                options={recordingOptions}
                value={String(limit.seconds)}
                widthClass="w-28"
              />
            </SettingRow>
          </SettingCard>
        </section>
      ) : (
        <section>
          <p className={cn(SECTION_TITLE, 'mb-1')}>{t.tierHeading}</p>
          <p className={cn(HINT_TEXT, 'mb-2')}>{t.tierHint}</p>
          <SettingCard ariaLabel={t.tierAriaLabel} role="radiogroup">
            {DISTURBANCE_TIERS.map(id => {
              const isSelected = tier === id

              return (
                <button
                  aria-checked={isSelected}
                  className={cn(
                    'flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-fill-hover',
                    isSelected && 'bg-accent-soft/35'
                  )}
                  key={id}
                  onClick={() => selectDisturbanceTier(id)}
                  onKeyDown={selectByArrow}
                  role="radio"
                  tabIndex={isSelected ? 0 : -1}
                  type="button"
                >
                  <div className="min-w-0 flex-1">
                    <div className={cn('text-[13px] font-medium', isSelected ? 'text-strong' : 'text-body')}>
                      {t.tiers[id].label}
                    </div>
                    <div className="mt-0.5 text-[11px] leading-relaxed text-muted">{t.tiers[id].hint}</div>
                  </div>
                  {isSelected ? <Check className="size-4 shrink-0 text-accent" /> : null}
                </button>
              )
            })}
          </SettingCard>
        </section>
      )}
    </div>
  )
}
