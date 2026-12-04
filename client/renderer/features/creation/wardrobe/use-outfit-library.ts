import { useStore } from '@nanostores/react'
import { useState } from 'react'

import { useRememberedScroll } from '@/shared/hooks/use-remembered-scroll'
import { log } from '@/shared/lib/log'
import { currentClearEpoch } from '@/shared/lib/storage'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'

import {
  $currentOutfitId,
  $outfits,
  $wardrobeStatus,
  deleteOutfit,
  retryOutfitDescription,
  wearOutfit
} from './wardrobe-store'

/** 衣柜列表与行级操作：读取、分页滚动恢复、删除与描述重试。 */
export function useOutfitLibrary() {
  const outfits = useStore($outfits)
  const currentOutfitId = useStore($currentOutfitId)
  const wardrobeStatus = useStore($wardrobeStatus)
  const t = useStrings().living.outfit
  const [busyId, setBusyId] = useState<string | null>(null)
  const libraryRef = useRememberedScroll('creation.wardrobe', outfits.length > 0)

  const withBusy = (id: string, action: () => Promise<unknown>): void => {
    const epoch = currentClearEpoch()
    setBusyId(id)
    void action().finally(() => {
      if (epoch === currentClearEpoch()) {
        setBusyId(null)
      }
    })
  }

  const completeDescription = (id: string): void => {
    const epoch = currentClearEpoch()

    withBusy(id, async () => {
      try {
        await retryOutfitDescription(id)
      } catch (err) {
        log.warn('outfit', 'retry description failed', err)

        if (epoch === currentClearEpoch()) {
          notifyError(err, t.descriptionRetryFailed)
        }
      }
    })
  }

  const removeOutfit = (id: string): void => {
    withBusy(id, async () => {
      try {
        await deleteOutfit(id)
      } catch (err) {
        log.warn('outfit', 'delete failed', err)
        notifyError(err, t.deleteFailed)
      }
    })
  }

  const changeOutfit = (id: string): void => {
    const epoch = currentClearEpoch()

    withBusy(id, async () => {
      try {
        await wearOutfit(id)
      } catch (error) {
        if (epoch === currentClearEpoch()) {
          notifyError(error, t.wearFailed)
        }
      }
    })
  }

  return {
    busyId,
    changeOutfit,
    completeDescription,
    currentOutfitId,
    libraryRef,
    outfits,
    removeOutfit,
    wardrobeStatus
  }
}
