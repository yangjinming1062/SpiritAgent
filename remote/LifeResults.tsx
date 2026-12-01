import type { ReactElement, ReactNode } from 'react'

import { type LifeEpisode, lifeResultKey, lifeResults } from '../shared/life-trajectory'

import type { RemoteApi } from './api'
import { ResultPreview, VisualVersionPreview } from './ResultPreview'
import { Media } from './ui'

type ResultLink = ReturnType<typeof lifeResults>[number]
const resultLabels = { visual: '查看影像', outfit: '查看造型', scene: '查看环境', action: '查看动作' }

function LifeResult({ api, link }: { api: RemoteApi; link: ResultLink }): ReactElement {
  if (link.kind === 'visual') {
    return <VisualVersionPreview api={api} id={link.id} label={resultLabels.visual} versionId={link.versionId} />
  }

  const load = async (): Promise<ReactNode> => {
    const { id, kind } = link
    switch (kind) {
      case 'outfit': {
        const { outfits } = await api.invoke('companion.get_outfits')
        const item = outfits.find(outfit => outfit.id === id)
        return item ? <Media type="image" url={item.fullbody_url} /> : <p>这件造型已无法查看。</p>
      }
      case 'scene': {
        const item = await api.invoke('companion_scenes.scene_detail_route', { path: { scene_id: id } })
        return <Media type="image" url={item.url} />
      }
      case 'action': {
        const item = await api.invoke('companion_actions.get_action', { path: { action_id: id } })
        return (
          <>
            <strong>{item.name}</strong>
            <p>{item.motion_description}</p>
          </>
        )
      }
    }
  }

  return <ResultPreview label={resultLabels[link.kind]} load={load} />
}

export function LifeResultPreviews({
  api,
  reference
}: {
  api: RemoteApi
  reference: LifeEpisode['result_ref']
}): ReactElement {
  return (
    <>
      {lifeResults(reference).map(link => (
        <LifeResult api={api} key={lifeResultKey(link)} link={link} />
      ))}
    </>
  )
}
