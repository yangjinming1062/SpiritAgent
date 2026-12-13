import { useStore } from '@nanostores/react'
import type React from 'react'

import { $manualReduceTransparency, setManualReduceTransparency } from '@/shared/lib/apply-no-blur'
import { selectByArrow } from '@/shared/lib/focus-cycle'
import { triggerHaptic } from '@/shared/lib/haptics'
import { Check } from '@/shared/lib/icons'
import { $theme, setUiTheme } from '@/shared/store/theme'
import { useStrings } from '@/shared/strings'
import { Badge, SettingCard, SettingRow, SettingsSectionIntro, Toggle } from '@/ui'
import { SPIRITAGENT_UI_THEMES } from '@ipc/contracts'

export function ThemePage(): React.JSX.Element {
  const t = useStrings().settings.theme
  const active = useStore($theme)
  const reduced = useStore($manualReduceTransparency)

  return (
    <div className="@container space-y-5">
      <SettingsSectionIntro hint={t.hint} title={t.heading} />
      <div
        aria-label={t.heading}
        className="grid grid-cols-1 gap-2 @[272px]:grid-cols-2 @[480px]:gap-3"
        role="radiogroup"
      >
        {SPIRITAGENT_UI_THEMES.map(theme => {
          const selected = theme === active
          const { label, description } = t.themes[theme]

          return (
            <button
              aria-checked={selected}
              className="theme-tile min-w-0 select-none text-left"
              key={theme}
              onClick={() => {
                if (!selected) {
                  triggerHaptic('open')
                  setUiTheme(theme)
                }
              }}
              onKeyDown={selectByArrow}
              role="radio"
              tabIndex={selected ? 0 : -1}
              type="button"
            >
              <div aria-hidden="true" className="theme-preview" data-preview={theme}>
                <div className="theme-preview-rail" />
                <div className="theme-preview-stage" />
              </div>
              <div className="mt-2 flex w-full items-center justify-between gap-1 text-[13px] font-medium text-strong">
                {label}
                {selected && (
                  <Badge className="gap-1 rounded-full px-1.5" tone="accent">
                    <Check aria-hidden className="size-2.5 stroke-[2.5]" />
                    <span className="hidden @[450px]:inline">{t.activeBadge}</span>
                  </Badge>
                )}
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{description}</p>
            </button>
          )
        })}
      </div>
      <SettingCard>
        <SettingRow description={t.reduceTransparencyDesc} label={t.reduceTransparency}>
          <Toggle
            ariaLabel={t.reduceTransparency}
            checked={reduced}
            onChange={next => {
              triggerHaptic('open')
              setManualReduceTransparency(next)
            }}
          />
        </SettingRow>
      </SettingCard>
    </div>
  )
}
