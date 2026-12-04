import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { $avatarSeeds, hydrateAvatarSeeds } from '@/features/character'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { ImageIcon, Pencil, ZoomIn } from '@/shared/lib/icons'
import { failureText, ipcErrorStatus } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, CreationFeedback } from '@/ui'
import { ImageLightboxButton } from '@/ui/image-lightbox-button'
import type { AvatarAppearance } from '@protocol'

import styles from './persona-page.module.css'

function IdentityImage({
  fit,
  label,
  loading,
  unavailable,
  viewLabel,
  url
}: {
  fit: 'cover' | 'contain'
  label: string
  loading: boolean
  unavailable: string
  viewLabel: string
  url: string | null
}): React.JSX.Element {
  const { common } = useStrings()
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  return (
    <figure className={styles.imageTile}>
      {url && url !== failedUrl ? (
        <ImageLightboxButton ariaLabel={viewLabel} className={styles.preview} name={label} url={url}>
          <img alt="" data-fit={fit} onError={() => setFailedUrl(url)} src={url} />
          <ZoomIn aria-hidden="true" className={styles.zoom} size={15} />
        </ImageLightboxButton>
      ) : (
        <div className={cn(styles.preview, styles.imagePlaceholder)}>
          <ImageIcon aria-hidden="true" size={21} />
          <span>{loading && !url ? common.loading : unavailable}</span>
        </div>
      )}
      <figcaption>{label}</figcaption>
    </figure>
  )
}

export function PortraitCard({
  name,
  onEdit,
  relationship,
  visible
}: {
  name: string
  onEdit: () => void
  relationship: string
  visible: boolean
}): React.JSX.Element | null {
  const strings = useStrings()
  const t = strings.settings.persona
  const images = useStore($avatarSeeds)
  const [avatar, setAvatar] = useState<AvatarAppearance | null>(null)
  const [loadingSeeds, setLoadingSeeds] = useState(true)
  const [checkedAvatar, setCheckedAvatar] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const begin = useAsyncGuard()
  const working = avatar?.preparation_status === 'queued' || avatar?.preparation_status === 'running'

  const retryable = Boolean(
    avatar?.preparation_status && ['failed', 'paused', 'unknown'].includes(avatar.preparation_status)
  )

  const fullbodyUrl = avatar?.is_fullbody_confirmed && avatar.id === images.avatarId ? images.fullbodySeedUrl : null

  useEffect(() => {
    const live = begin()
    void hydrateAvatarSeeds().finally(() => {
      if (live()) {
        setLoadingSeeds(false)
      }
    })
  }, [begin])

  useEffect(() => {
    let active = true
    const scope = captureAuthScope()

    const refresh = async (): Promise<void> => {
      try {
        const next = await requestResource('companion.get_avatar')

        if (active && scope?.()) {
          setAvatar(next)
          setError(null)
        }
      } catch (failure) {
        if (active && scope?.()) {
          if (ipcErrorStatus(failure) === 404) {
            setAvatar(null)
            setError(null)
          } else {
            setError(failureText(failure, strings.common.operationFailed))
          }
        }
      } finally {
        if (active && scope?.()) {
          setCheckedAvatar(true)
        }
      }
    }

    void refresh()

    const timer = working
      ? window.setInterval(() => {
          void refresh()
        }, 5000)
      : undefined

    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [images, working, strings.common.operationFailed])

  const retryPreparation = (): void => {
    if (!avatar) {
      return
    }

    const scope = captureAuthScope()
    const live = begin()
    setBusy(true)

    void requestResource('companion.retry_appearance_preparation', {
      path: { avatar_id: avatar.id },
      body: { expected_revision: avatar.identity_revision }
    })
      .then(next => {
        if (live() && scope?.()) {
          setAvatar(next)
          setError(null)
        }
      })
      .catch(failure => {
        if (live() && scope?.()) {
          setError(failureText(failure, strings.common.operationFailed))
        }
      })
      .finally(() => {
        if (live() && scope?.()) {
          setBusy(false)
        }
      })
  }

  // 已确认的形象状态随档案存活，编辑表单只隐藏预览。
  if (!visible) {
    return null
  }

  return (
    <section aria-labelledby="companion-profile-name" className={styles.hero}>
      <div className={styles.media}>
        <IdentityImage
          fit="cover"
          label={t.profilePortrait}
          loading={loadingSeeds}
          unavailable={t.profileImageUnavailable}
          url={images.avatarUrl}
          viewLabel={t.viewPortrait}
        />
        <IdentityImage
          fit="contain"
          label={t.profileFullbody}
          loading={loadingSeeds || !checkedAvatar}
          unavailable={t.profileImageUnavailable}
          url={fullbodyUrl}
          viewLabel={t.viewFullbody}
        />
      </div>
      <div className={styles.identity}>
        <div className={styles.identityText}>
          <h1 className={styles.name} id="companion-profile-name" title={name}>
            {name}
          </h1>
          {relationship ? (
            <dl className={styles.relationship}>
              <dt>{t.relationshipToUser}</dt>
              <dd>{relationship}</dd>
            </dl>
          ) : null}
        </div>
        <button className={cn(BTN_SUBTLE, styles.editButton)} data-persona-edit-trigger onClick={onEdit} type="button">
          <Pencil aria-hidden="true" size={14} />
          {t.editProfile}
        </button>
      </div>

      {working || error || avatar?.preparation_error || retryable ? (
        <div className={styles.appearanceStatus}>
          {working ? <CreationFeedback state="working" title={t.preparationWorking} /> : null}
          {error || avatar?.preparation_error ? (
            <CreationFeedback state="error" title={error || avatar?.preparation_error || ''} />
          ) : null}
          {retryable ? (
            <button className={BTN_SUBTLE} disabled={busy} onClick={retryPreparation} type="button">
              {t.preparationRetry}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
