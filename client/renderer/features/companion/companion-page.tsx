import { useStore } from '@nanostores/react'
import type React from 'react'

import { $companionSection, openCompanion } from '@/app/navigation/app-navigation'
import { Brain, Users, Volume2 } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import type { AppPageProps } from '@/shared/types/app-page'
import { COMPANION_SECTIONS, type CompanionSection } from '@ipc/contracts'

import styles from './companion-page.module.css'
import { MemorySection } from './memory-section'
import { PersonaPage } from './persona-page'
import { VoicePage } from './voice-page'

const SECTIONS = {
  profile: { icon: Users, Page: PersonaPage },
  voice: { icon: Volume2, Page: VoicePage },
  memory: { icon: Brain, Page: MemorySection }
} satisfies Record<CompanionSection, { icon: typeof Users; Page: React.ComponentType }>

export function CompanionHub(_props: AppPageProps): React.JSX.Element {
  const section = useStore($companionSection)
  const { categoriesAria, sections } = useStrings().settings.persona
  const { Page } = SECTIONS[section]

  return (
    <div className={styles.page}>
      <nav aria-label={categoriesAria} className={styles.navigation}>
        <div className={styles.entries}>
          {COMPANION_SECTIONS.map(id => {
            const { icon: Icon } = SECTIONS[id]

            return (
              <button
                aria-current={section === id ? 'page' : undefined}
                className={styles.entry}
                key={id}
                onClick={() => {
                  if (section !== id) {
                    void openCompanion(id)
                  }
                }}
                type="button"
              >
                <Icon aria-hidden="true" size={17} />
                {sections[id]}
              </button>
            )
          })}
        </div>
      </nav>
      <section aria-label={sections[section]} className={styles.content}>
        <Page />
      </section>
    </div>
  )
}
