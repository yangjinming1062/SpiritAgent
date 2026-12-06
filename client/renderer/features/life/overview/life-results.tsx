import type React from 'react'

import { openCreation } from '@/app/navigation/app-navigation'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE } from '@/ui'

import { type LifeEpisode, lifeResultKey, lifeResults } from '../../../../../shared/life-trajectory'

export function LifeResultLinks({ reference }: { reference: LifeEpisode['result_ref'] }): React.JSX.Element {
  const { life: t } = useStrings()

  const targets = {
    outfit: { section: 'wardrobe', target: 'outfitId', label: t.openOutfit },
    scene: { section: 'environment', target: 'sceneId', label: t.openScene },
    action: { section: 'actions', target: 'actionId', label: t.openAction }
  } as const

  return (
    <>
      {lifeResults(reference).map(link => {
        const { id, kind } = link
        const { section, target, label } = targets[kind]

        return (
          <button
            className={BTN_SUBTLE}
            key={lifeResultKey(link)}
            onClick={() => void openCreation(section, { [target]: id })}
            type="button"
          >
            {label}
          </button>
        )
      })}
    </>
  )
}
