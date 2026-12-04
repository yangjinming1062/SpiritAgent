import { useStore } from '@nanostores/react'
import type React from 'react'
import { useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { usePanelAction } from '@/shared/hooks/use-panel-action'
import { ArrowLeft } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import {
  Badge,
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SUBTLE,
  confirmAction,
  PortraitLightbox,
  SettingCard,
  SettingsContent
} from '@/ui'

import {
  $currentOutfitId,
  $outfits,
  $wardrobeStatus,
  deleteOutfit,
  hydrateWardrobe,
  retryOutfitDescription,
  wearOutfit
} from './wardrobe-store'

export function OutfitDetail({ outfitId, onBack }: { outfitId: string; onBack: () => void }): React.JSX.Element {
  const outfit = useStore($outfits).find(item => item.id === outfitId)
  const current = useStore($currentOutfitId) === outfitId
  const wardrobeStatus = useStore($wardrobeStatus)
  const dict = useStrings()
  const t = dict.living.outfit
  const { busy, run } = usePanelAction()
  const begin = useAsyncGuard()
  const [zoom, setZoom] = useState(false)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const [previewRevision, setPreviewRevision] = useState(0)

  // 有地址时以图片加载结果为准，尚无地址但有存储路径时提示重新取图。
  const previewFailed = outfit?.fullbodyUrl ? failedUrl === outfit.fullbodyUrl : Boolean(outfit?.fullbodyPath)

  return (
    <SettingsContent>
      <button className={BTN_GHOST} onClick={onBack} type="button">
        <ArrowLeft className="size-4" />
        {dict.common.back}
      </button>
      {outfit && (
        <SettingCard>
          <div className="flex flex-col gap-4 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium">{outfit.name}</h2>
              {current ? <Badge tone="accent">{t.currentOutfit}</Badge> : null}
            </div>
            {outfit.fullbodyUrl && (
              <button className="flex h-80 justify-center" onClick={() => setZoom(true)} type="button">
                <img
                  alt={outfit.name}
                  className="h-full w-full object-contain"
                  key={previewRevision}
                  onError={() => setFailedUrl(outfit.fullbodyUrl)}
                  onLoad={() => setFailedUrl(null)}
                  src={outfit.fullbodyUrl}
                />
              </button>
            )}
            {previewFailed && (
              <button
                className={BTN_SUBTLE}
                disabled={busy}
                onClick={() => {
                  setPreviewRevision(value => value + 1)
                  void run(() => hydrateWardrobe({ revalidateAssets: true }), { failure: t.confirmFailed })
                }}
                type="button"
              >
                {dict.companion.egg.failed} · {dict.common.retry}
              </button>
            )}
            <p className="whitespace-pre-wrap text-xs text-muted">
              {outfit.description ||
                (outfit.status === 'ready' &&
                (outfit.descriptionStatus === 'pending' || outfit.descriptionStatus === 'processing')
                  ? t.descriptionPending
                  : t.noDescription)}
            </p>
            {outfit.descriptionError && <p className="text-xs text-danger-fg">{outfit.descriptionError}</p>}
            <div className="flex flex-wrap gap-2">
              {!current && outfit.status === 'ready' && outfit.fullbodyPath ? (
                <button
                  className={BTN_PRIMARY}
                  disabled={busy || wardrobeStatus !== 'loaded'}
                  onClick={() => void run(() => wearOutfit(outfit.id), { failure: t.wearFailed })}
                  type="button"
                >
                  {t.actions.wear}
                </button>
              ) : null}
              {outfit.descriptionStatus === 'failed' && (
                <button
                  className={BTN_SUBTLE}
                  disabled={busy}
                  onClick={() =>
                    void run(() => retryOutfitDescription(outfit.id), { failure: t.descriptionRetryFailed })
                  }
                  type="button"
                >
                  {t.retryDescription}
                </button>
              )}
              <button
                className={BTN_SUBTLE}
                disabled={busy}
                onClick={() => {
                  const live = begin()
                  void confirmAction({
                    title: t.actions.deleteTitle,
                    description: outfit.status === 'ready' ? t.deleteLinkedVisuals(outfit.name) : outfit.name,
                    confirmLabel: t.actions.delete,
                    variant: 'destructive'
                  }).then(confirmed => {
                    if (confirmed && live()) {
                      void run(
                        async () => {
                          await deleteOutfit(outfit.id)

                          if (live()) {
                            onBack()
                          }
                        },
                        { failure: t.deleteFailed }
                      )
                    }
                  })
                }}
                type="button"
              >
                {t.actions.delete}
              </button>
            </div>
          </div>
        </SettingCard>
      )}
      {zoom && outfit?.fullbodyUrl && (
        <PortraitLightbox name={outfit.name} onClose={() => setZoom(false)} url={outfit.fullbodyUrl} />
      )}
    </SettingsContent>
  )
}
