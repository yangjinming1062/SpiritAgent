import { useStore } from '@nanostores/react'
import type React from 'react'
import { useEffect } from 'react'

import { useNavigationDetail } from '@/app/navigation/navigation-detail'
import { localSearch } from '@/shared/hooks/use-local-search'
import { $auth } from '@/shared/store/auth'

import { $appearanceUi, updateAppearanceUi } from './appearance-ui-state'
import { OutfitDetail } from './outfit-detail'
import { OutfitSection } from './outfit-section'
import { $outfits, $wardrobeStatus, hydrateWardrobe } from './wardrobe-store'

export function AppearancePage(): React.JSX.Element {
  const authKind = useStore($auth).kind
  const outfits = useStore($outfits)

  const [selectedOutfitId, setSelectedOutfitId] = useNavigationDetail<string | null>(
    target =>
      target.location.page === 'creation' && target.location.section === 'wardrobe'
        ? target.focus.page === 'creation'
          ? (target.focus.outfitId ?? null)
          : null
        : undefined,
    null
  )

  const loaded = useStore($wardrobeStatus) === 'loaded'
  const { libraryQuery } = useStore($appearanceUi)
  const librarySearch = localSearch(libraryQuery ?? '', query => updateAppearanceUi({ libraryQuery: query }))

  useEffect(() => {
    if (authKind === 'authenticated') {
      void hydrateWardrobe()
    }
  }, [authKind])

  // 详情指向的着装不存在（已删除或未入柜）时退回列表。
  useEffect(() => {
    if (loaded && selectedOutfitId !== null && !outfits.some(outfit => outfit.id === selectedOutfitId)) {
      setSelectedOutfitId(null)
    }
  }, [loaded, outfits, selectedOutfitId, setSelectedOutfitId])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {selectedOutfitId === null ? (
        <OutfitSection onSelectOutfit={setSelectedOutfitId} search={librarySearch} />
      ) : (
        <OutfitDetail onBack={() => setSelectedOutfitId(null)} outfitId={selectedOutfitId} />
      )}
    </div>
  )
}
