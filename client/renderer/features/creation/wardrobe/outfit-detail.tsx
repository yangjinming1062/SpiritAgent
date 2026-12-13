import { useStore } from '@nanostores/react'
import type React from 'react'

import { useResolvedMediaSrc } from '@/features/media'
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
  ErrorBanner,
  ImageLightboxButton,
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
  const preview = useResolvedMediaSrc({ type: 'image', url: outfit?.fullbody_url ?? '' })

  return (
    <SettingsContent>
      <button className={BTN_GHOST} onClick={onBack} type="button">
        <ArrowLeft className="size-4" />
        {dict.common.back}
      </button>
      {wardrobeStatus === 'error' && (
        <ErrorBanner message={t.loadFailed} onRetry={() => void hydrateWardrobe()} retryLabel={dict.common.retry} />
      )}
      {outfit && (
        <SettingCard>
          <div className="flex flex-col gap-4 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-medium">{outfit.name}</h2>
              {current ? <Badge tone="accent">{t.currentOutfit}</Badge> : null}
            </div>
            {preview.src ? (
              <ImageLightboxButton
                ariaLabel={t.zoomOutfit(outfit.name)}
                className="flex h-80 justify-center"
                name={outfit.name}
                url={preview.src}
              >
                <img
                  alt={outfit.name}
                  className="size-full object-contain"
                  onError={preview.onError}
                  src={preview.src}
                />
              </ImageLightboxButton>
            ) : preview.status === 'failed' ? (
              <ErrorBanner
                message={dict.creation.imageLoadFailed}
                onRetry={preview.onRetry}
                retryLabel={dict.common.retry}
              />
            ) : outfit.fullbody_url ? (
              <p className="text-sm text-muted" role="status">
                {dict.common.loading}
              </p>
            ) : null}
            <p className="whitespace-pre-wrap text-xs text-muted">
              {outfit.description ||
                (outfit.status === 'ready' &&
                (outfit.description_status === 'pending' || outfit.description_status === 'processing')
                  ? t.descriptionPending
                  : t.noDescription)}
            </p>
            {outfit.description_error && <p className="text-xs text-danger-fg">{outfit.description_error}</p>}
            <div className="flex flex-wrap gap-2">
              {!current && outfit.status === 'ready' && outfit.fullbody_url ? (
                <button
                  className={BTN_PRIMARY}
                  disabled={busy || wardrobeStatus !== 'loaded'}
                  onClick={() => void run(() => wearOutfit(outfit.id), { failure: t.wearFailed })}
                  type="button"
                >
                  {t.actions.wear}
                </button>
              ) : null}
              {outfit.description_status === 'failed' && (
                <button
                  className={BTN_SUBTLE}
                  disabled={busy || wardrobeStatus !== 'loaded'}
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
                disabled={busy || wardrobeStatus !== 'loaded'}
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
    </SettingsContent>
  )
}
