import type React from 'react'

import type { LocalSearch } from '@/shared/hooks/use-local-search'
import { PortraitLightbox } from '@/ui'

import { OutfitEditor } from './outfit-editor'
import { OutfitList } from './outfit-list'
import { OutfitReviewTasks } from './outfit-review-tasks'
import { useOutfitSection } from './use-outfit-section'

interface OutfitSectionProps {
  onSelectOutfit: (id: string) => void
  search: LocalSearch
}

/** 造型页：列表与制作区共用同一模型，页面只负责装配与自备图流程。 */
export function OutfitSection({ onSelectOutfit, search }: OutfitSectionProps): React.JSX.Element {
  const model = useOutfitSection({ onSelectOutfit, search })

  const { designing, session, zoomUrl, setZoomUrl, t } = model

  return (
    <div className="flex min-h-0 flex-1 flex-col border-b border-line-hairline bg-surface-panel">
      <OutfitReviewTasks refreshKey={session.busy} />
      {designing ? <OutfitEditor model={model} /> : <OutfitList model={model} />}

      {zoomUrl && <PortraitLightbox name={t.imageAlt} onClose={() => setZoomUrl(null)} url={zoomUrl} />}
    </div>
  )
}
