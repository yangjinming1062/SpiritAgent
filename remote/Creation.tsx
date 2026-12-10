import {
  IconActivity,
  IconArrowLeft,
  IconChevronRight,
  IconHome,
  IconPhotoVideo,
  IconShirt,
  IconVideo
} from '@tabler/icons-react'
import type { ReactElement } from 'react'
import { useState } from 'react'

import { Actions } from './Actions'
import type { RemoteApi, RemoteGateway } from './api'
import { usePageScroll, usePageState } from './page-state'
import { SceneLibrary } from './SceneLibrary'
import { focusAfterRender } from './ui'
import { VisualCreate, type VisualCreationResult, type VisualEditor } from './VisualCreate'
import { VisualJobProgress, Visuals } from './Visuals'
import { Wardrobe } from './Wardrobe'

const MATERIALS = [
  { id: 'outfit', title: '造型', hint: '设计和查看伙伴的穿搭', icon: IconShirt },
  { id: 'scene', title: '环境', hint: '制作和查看生活场景', icon: IconHome },
  { id: 'action', title: '动作', hint: '添加影像中可用的动作', icon: IconActivity }
] as const

export type MaterialSection = (typeof MATERIALS)[number]['id']
export type CreationSection = 'home' | 'visuals' | MaterialSection

type EditorTarget = { mode: VisualEditor; returnTo: 'home' | 'visuals' }

const TITLE_SELECTOR = '.creation-page h1[tabindex="-1"]'

export function useCreationSection() {
  const [savedSection, setSection] = usePageState<CreationSection>('creation.section', 'home')
  const section = savedSection === 'visuals' || MATERIALS.some(item => item.id === savedSection) ? savedSection : 'home'
  return [section, setSection] as const
}

export function Creation({
  api,
  gateway,
  refresh,
  section,
  onSelect
}: {
  api: RemoteApi
  gateway: RemoteGateway
  refresh: number
  section: CreationSection
  onSelect: (section: CreationSection) => void
}): ReactElement {
  const [editor, setEditor] = usePageState<EditorTarget | null>('creation.editor', null)
  const [result, setResult] = useState<VisualCreationResult | null>(null)
  usePageScroll('creation.home', section === 'home')

  const openSection = (next: CreationSection): void => {
    setEditor(null)
    setResult(null)
    onSelect(next)
    focusAfterRender(TITLE_SELECTOR)
  }

  const openEditor = (mode: VisualEditor, returnTo: EditorTarget['returnTo']): void => {
    setResult(null)
    setEditor({ mode, returnTo })
    onSelect('visuals')
    focusAfterRender(TITLE_SELECTOR)
  }

  const finishEditor = (created: VisualCreationResult): void => {
    setResult(created)
    setEditor(null)
    focusAfterRender(TITLE_SELECTOR)
  }

  const backToEntry = (from: CreationSection): void => {
    openSection('home')
    focusAfterRender(`[data-creation-entry="${from}"]`)
  }

  if (section === 'home') {
    return (
      <div className="page creation-page">
        <h1 tabIndex={-1}>创作</h1>
        <div className="creation-choices">
          <button
            className="creation-choice primary"
            data-creation-entry="create"
            onClick={() => openEditor('create', 'home')}
            type="button"
          >
            <IconVideo aria-hidden="true" size={24} stroke={1.7} />
            <span>
              <strong>制作影像</strong>
              <small>用描述或参考素材制作照片和视频</small>
            </span>
            <IconChevronRight aria-hidden="true" size={18} />
          </button>
          <button
            className="creation-choice"
            data-creation-entry="visuals"
            onClick={() => openSection('visuals')}
            type="button"
          >
            <IconPhotoVideo aria-hidden="true" size={24} stroke={1.7} />
            <span>
              <strong>查看作品</strong>
            </span>
            <IconChevronRight aria-hidden="true" size={18} />
          </button>
        </div>
        <section aria-labelledby="creation-materials" className="creation-materials">
          <h2 id="creation-materials">素材</h2>
          <div className="creation-material-list">
            {MATERIALS.map(({ id, title, hint, icon: Icon }) => (
              <button
                className="creation-choice"
                data-creation-entry={id}
                key={id}
                onClick={() => openSection(id)}
                type="button"
              >
                <Icon aria-hidden="true" size={22} stroke={1.7} />
                <span>
                  <strong>{title}</strong>
                  <small>{hint}</small>
                </span>
                <IconChevronRight aria-hidden="true" size={18} />
              </button>
            ))}
          </div>
        </section>
      </div>
    )
  }

  if (section === 'visuals' && editor) {
    return (
      <div className="page creation-page">
        <VisualCreate
          api={api}
          key={editor.mode}
          mode={editor.mode}
          onBack={() => {
            openSection(editor.returnTo)
            focusAfterRender(
              editor.returnTo === 'home'
                ? '[data-creation-entry="create"]'
                : `[data-visual-editor="${editor.mode === 'upload' ? 'upload' : 'create'}"]`
            )
          }}
          onDone={finishEditor}
          onOpenSection={next => {
            onSelect(next)
            focusAfterRender(TITLE_SELECTOR)
          }}
          onSwitchMode={mode => openEditor(mode, editor.returnTo)}
          returnTo={editor.returnTo}
        />
      </div>
    )
  }

  if (section === 'visuals' && result?.kind === 'job') {
    return (
      <div className="page creation-page">
        <VisualJobProgress
          api={api}
          initialJob={result.job}
          onBack={() => {
            setResult(null)
            focusAfterRender(TITLE_SELECTOR)
          }}
          onOpenVisual={visual => finishEditor({ kind: 'visual', visual })}
          refresh={refresh}
        />
      </div>
    )
  }

  return (
    <div className="page creation-page">
      {section !== 'visuals' ? (
        <button
          className="creation-back"
          onClick={() => {
            if (editor) {
              onSelect('visuals')
              focusAfterRender('[data-creation-material-next]')
            } else {
              backToEntry(section)
            }
          }}
          type="button"
        >
          <IconArrowLeft aria-hidden="true" size={16} />
          {editor ? '返回制作' : '返回创作'}
        </button>
      ) : null}
      {section === 'visuals' ? (
        <Visuals
          api={api}
          gateway={gateway}
          initialVisual={result?.kind === 'visual' ? result.visual : undefined}
          onBack={() => backToEntry('visuals')}
          onDetailClosed={() => setResult(null)}
          onOpenEditor={mode => openEditor(mode, 'visuals')}
          refresh={refresh}
        />
      ) : section === 'action' ? (
        <Actions api={api} refresh={refresh} />
      ) : section === 'scene' ? (
        <SceneLibrary api={api} refresh={refresh} />
      ) : (
        <Wardrobe api={api} refresh={refresh} />
      )}
    </div>
  )
}
