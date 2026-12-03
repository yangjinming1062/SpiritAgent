import { useStore } from '@nanostores/react'
import type React from 'react'
import { useLayoutEffect, useRef } from 'react'

import { $appNavigationTarget, $creationSection, openCreation } from '@/app/navigation/app-navigation'
import { MediaViewerOverlay, MediaViewHost } from '@/features/media'
import { Activity, ArrowLeft, ArrowRight, ChevronDown, Home, LayoutGrid, Shirt, Video } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import type { AppPageProps } from '@/shared/types/app-page'
import { SettingsContent } from '@/ui'
import type { CreationSection } from '@ipc/contracts'

import { ActionsPage } from './actions/actions-page'
import { $creationActivity, type CreationActivityItem } from './creation-activity'
import styles from './creation-page.module.css'
import { ScenePage } from './environment/scene-page'
import { sceneTaskFeedback } from './environment/scene/task-feedback'
import { visualJobLabel, visualJobStatus } from './visuals/visual-labels'
import { VisualsPage } from './visuals/visuals-page'
import { selectVisualsSection } from './visuals/visuals-state'
import { AppearancePage } from './wardrobe/appearance-page'

const MATERIALS = [
  { id: 'wardrobe', icon: Shirt, hint: 'wardrobeHint', Page: AppearancePage },
  { id: 'environment', icon: Home, hint: 'environmentHint', Page: ScenePage },
  { id: 'actions', icon: Activity, hint: 'actionsHint', Page: ActionsPage }
] as const

type HomeEntry = 'create' | 'visuals' | 'attention' | (typeof MATERIALS)[number]['id']

export function CreationPage({ containerRef, foreground, mediaViewId, visible }: AppPageProps): React.JSX.Element {
  const section = useStore($creationSection)
  const { focus } = useStore($appNavigationTarget)
  const strings = useStrings()
  const copy = strings.creationHome
  const material = MATERIALS.find(item => item.id === section)
  const rootRef = useRef<HTMLDivElement>(null)
  const homeEntry = useRef<HomeEntry | null>(null)
  const lastFocused = useRef<CreationSection | null>(null)

  useLayoutEffect(() => {
    if (!visible || !foreground || lastFocused.current === section) {
      return
    }

    lastFocused.current = section
    const root = rootRef.current

    if (section === 'home') {
      const entry = homeEntry.current
      const trigger = entry ? root?.querySelector<HTMLElement>(`[data-creation-entry="${entry}"]`) : null
      const destination = trigger ?? root?.querySelector<HTMLElement>('[data-creation-heading]')
      destination?.focus({ preventScroll: true })
      homeEntry.current = null
    } else if (section !== 'visuals') {
      root?.querySelector<HTMLElement>('[data-creation-heading]')?.focus({ preventScroll: true })
    }
  }, [foreground, section, visible])

  const editor = focus.page === 'creation' ? focus.visualEditor : undefined
  const returnToEditor = editor && editor !== 'upload'

  const goBack = (): void => {
    if (returnToEditor && focus.page === 'creation') {
      void openCreation('visuals', { visualEditor: editor, visualReturnTo: focus.visualReturnTo })
    } else {
      void openCreation()
    }
  }

  return (
    <MediaViewHost viewId={mediaViewId}>
      <div className={styles.page} ref={rootRef}>
        {section === 'home' ? (
          <CreationHome
            onLeave={entry => {
              homeEntry.current = entry
            }}
          />
        ) : section === 'visuals' ? (
          <VisualsPage />
        ) : material ? (
          <>
            <header className={styles.materialHeader}>
              <button className={styles.back} onClick={goBack} type="button">
                <ArrowLeft aria-hidden="true" size={16} />
                {returnToEditor ? copy.backToEditor : copy.back}
              </button>
              <h1 data-creation-heading tabIndex={-1}>
                {strings.settings.persona.sections[material.id]}
              </h1>
            </header>
            <material.Page />
          </>
        ) : null}
      </div>
      <MediaViewerOverlay containerRef={containerRef} viewId={mediaViewId} windowId={1} />
    </MediaViewHost>
  )
}

function CreationHome({ onLeave }: { onLeave: (entry: HomeEntry) => void }): React.JSX.Element {
  const strings = useStrings()
  const copy = strings.creationHome
  const labels = strings.settings.persona.sections
  const activity = useStore($creationActivity)
  const attention = activity.filter(item => item.group === 'attention')

  const openTarget = (item: CreationActivityItem): void => {
    onLeave('attention')

    if (item.visualJob) {
      selectVisualsSection(item.visualJob.asset_kind === 'actor' ? 'sprite' : 'complete')
    }

    void openCreation(item.section, {
      ...(item.actionId ? { actionId: item.actionId } : {}),
      ...(item.scene ? { sceneId: item.scene.id } : {}),
      ...(item.visualJob ? { visualJobId: item.visualJob.id } : {})
    })
  }

  return (
    <SettingsContent>
      <div className={styles.home}>
        <h1 className={styles.title} data-creation-heading tabIndex={-1}>
          {strings.living.rail.creation}
        </h1>

        <div className={styles.tasks}>
          <button
            className={styles.primary}
            data-creation-entry="create"
            onClick={() => {
              onLeave('create')
              void openCreation('visuals', { visualEditor: 'create', visualReturnTo: 'home' })
            }}
            type="button"
          >
            <span aria-hidden="true" className={styles.icon}>
              <Video size={24} />
            </span>
            <span className={styles.cardText}>
              <strong>{copy.makeVisual}</strong>
              <span>{copy.makeVisualHint}</span>
            </span>
            <ArrowRight aria-hidden="true" className={styles.arrow} size={19} />
          </button>

          <button
            className={styles.card}
            data-creation-entry="visuals"
            onClick={() => {
              onLeave('visuals')
              void openCreation('visuals')
            }}
            type="button"
          >
            <span aria-hidden="true" className={styles.icon}>
              <LayoutGrid size={22} />
            </span>
            <span className={styles.cardText}>
              <strong>{copy.viewWorks}</strong>
            </span>
            <ArrowRight aria-hidden="true" className={styles.arrow} size={18} />
          </button>
        </div>

        <section aria-label={copy.materials} className={styles.materials}>
          <h2>{copy.materials}</h2>
          <div className={styles.materialGrid}>
            {MATERIALS.map(({ id, icon: Icon, hint }) => (
              <button
                className={styles.card}
                data-creation-entry={id}
                key={id}
                onClick={() => {
                  onLeave(id)
                  void openCreation(id)
                }}
                type="button"
              >
                <span aria-hidden="true" className={styles.icon}>
                  <Icon size={20} />
                </span>
                <span className={styles.cardText}>
                  <strong>{labels[id]}</strong>
                  <span>{copy[hint]}</span>
                </span>
                <ArrowRight aria-hidden="true" className={styles.arrow} size={16} />
              </button>
            ))}
          </div>
        </section>

        {attention.length > 0 && (
          <details className={styles.attention}>
            <summary data-creation-entry="attention">
              <span>{copy.attention(attention.length)}</span>
              <ChevronDown aria-hidden="true" size={16} />
            </summary>
            <ul>
              {attention.map(item => (
                <li key={item.id}>
                  <button onClick={() => openTarget(item)} type="button">
                    <span>
                      {item.visualJob
                        ? visualJobLabel(item.visualJob, strings.visuals)
                        : item.scene?.title || labels[item.section]}
                    </span>
                    <span className={styles.attentionStatus}>{activityStateText(item, strings)}</span>
                    <ArrowRight aria-hidden="true" size={16} />
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </SettingsContent>
  )
}

/** 活动条状态文案：内部状态码按所属分区映射为用户可读词，未识别码原样显示。 */
function activityStateText(item: CreationActivityItem, strings: ReturnType<typeof useStrings>): string {
  if (item.visualJob) {
    return visualJobStatus(item.visualJob, strings.visuals)
  }

  if (item.section === 'actions') {
    return strings.actions.statusLabels[item.state as keyof typeof strings.actions.statusLabels] ?? item.state
  }

  if (item.section === 'environment') {
    if (item.state === 'creation_unknown') {
      return strings.creation.unknown
    }

    return sceneTaskFeedback(item.scene ?? null, strings)?.title ?? strings.living.scene.pendingOverlay
  }

  return strings.visuals.jobState[item.state] ?? item.state
}
