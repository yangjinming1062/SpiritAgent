import { useStore } from '@nanostores/react'

import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { useRememberedScroll } from '@/shared/hooks/use-remembered-scroll'
import { useStrings } from '@/shared/strings'

import {
  $currentOutfitId,
  $outfits,
  $wardrobeStatus,
  deleteOutfit,
  retryOutfitDescription,
  wearOutfit
} from './wardrobe-store'

export function useOutfitLibrary() {
  const outfits = useStore($outfits)
  const currentOutfitId = useStore($currentOutfitId)
  const wardrobeStatus = useStore($wardrobeStatus)
  const t = useStrings().living.outfit
  const { busyKey, run } = usePanelAction()
  const libraryRef = useRememberedScroll('creation.wardrobe', outfits.length > 0)

  return {
    busyId: busyKey,
    changeOutfit: (key: string) => void run(() => wearOutfit(key), { failure: t.wearFailed, key }),
    completeDescription: (key: string) =>
      void run(() => retryOutfitDescription(key), { failure: t.descriptionRetryFailed, key }),
    removeOutfit: (key: string) => void run(() => deleteOutfit(key), { failure: t.deleteFailed, key }),
    currentOutfitId,
    libraryRef,
    outfits,
    wardrobeStatus
  }
}
