import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import {
  $avatarAppearance,
  $portraitUrl,
  applyPortrait,
  hydratePortrait,
  reloadPortraitImage
} from '@/features/character'
import { useResolvedMediaSrc } from '@/features/media'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { ImageIcon, Pencil, ZoomIn } from '@/shared/lib/icons'
import { failureText } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import { BTN_SUBTLE, CreationFeedback, ErrorBanner } from '@/ui'
import { ImageLightboxButton } from '@/ui/image-lightbox-button'

import styles from './persona-page.module.css'

function IdentityImage({
  fit,
  label,
  loading,
  onError,
  viewLabel,
  url
}: {
  fit: 'cover' | 'contain'
  label: string
  loading: boolean
  onError: () => void
  viewLabel: string
  url?: string | null
}): React.JSX.Element {
  const { common, settings } = useStrings()

  return (
    <figure className={styles.imageTile}>
      {url ? (
        <ImageLightboxButton ariaLabel={viewLabel} className={styles.preview} name={label} url={url}>
          <img alt="" data-fit={fit} onError={onError} src={url} />
          <ZoomIn aria-hidden="true" className={styles.zoom} size={15} />
        </ImageLightboxButton>
      ) : (
        <div className={cn(styles.preview, styles.imagePlaceholder)}>
          <ImageIcon aria-hidden="true" size={21} />
          <span>{loading ? common.loading : settings.persona.profileImageUnavailable}</span>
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
  const avatar = useStore($avatarAppearance)
  const portrait = useStore($portraitUrl)
  const [failedImage, setFailedImage] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const begin = useAsyncGuard()
  const working = avatar?.preparation_status === 'queued' || avatar?.preparation_status === 'running'
  const retryable = avatar?.preparation_status && ['failed', 'paused', 'unknown'].includes(avatar.preparation_status)
  const bodyUrl = visible && avatar?.is_fullbody_confirmed ? avatar.seed_fullbody_url : ''
  const body = useResolvedMediaSrc({ type: 'image', url: bodyUrl })
  const failedPortrait = !!avatar && (!portrait || portrait === failedImage)

  useEffect(() => {
    if (!visible) {
      return
    }

    let stopped = false
    const live = begin()
    void hydratePortrait().then(ok => {
      if (!stopped && live()) {
        setLoadFailed(!ok)
        setLoading(false)
      }
    })

    return () => {
      stopped = true
    }
  }, [begin, visible])

  useEffect(() => {
    if (!working || !visible) {
      return
    }

    const live = begin()
    let stopped = false

    const refresh = async (): Promise<void> => {
      const ok = await hydratePortrait()

      if (!stopped && live()) {
        setLoadFailed(!ok)
        timer = window.setTimeout(refresh, 5000)
      }
    }

    let timer = window.setTimeout(refresh, 5000)

    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [begin, visible, working])

  const retryLoad = async (): Promise<void> => {
    const live = begin()
    setLoading(true)

    if (body.status === 'failed') {
      body.onRetry()
    }

    const ok = failedPortrait && !loadFailed ? !!(await reloadPortraitImage()) : await hydratePortrait()

    if (live()) {
      setFailedImage(null)
      setLoading(false)
      setLoadFailed(!ok)
    }
  }

  const retryPreparation = async (): Promise<void> => {
    if (!avatar || busy) {
      return
    }

    const scope = captureAuthScope()
    const live = begin()
    const current = () => live() && !!scope?.() && $avatarAppearance.get() === avatar
    setBusy(true)
    setError(null)

    try {
      const next = await requestResource('companion.retry_appearance_preparation', {
        path: { avatar_id: avatar.id },
        body: { expected_revision: avatar.identity_revision }
      })

      if (next?.id !== avatar.id || next.identity_revision !== avatar.identity_revision) {
        throw new Error(strings.common.changedElsewhere)
      }

      await applyPortrait(next, current)
    } catch (failure) {
      if (current()) {
        setError(failureText(failure, strings.common.operationFailed))
      }
    } finally {
      if (live()) {
        setBusy(false)
      }
    }
  }

  if (!visible) {
    return null
  }

  return (
    <section aria-labelledby="companion-profile-name" className={styles.hero}>
      <div className={styles.media}>
        <IdentityImage
          fit="cover"
          label={t.profilePortrait}
          loading={loading}
          onError={() => setFailedImage(portrait)}
          url={portrait === failedImage ? null : portrait}
          viewLabel={t.viewPortrait}
        />
        <IdentityImage
          fit="contain"
          label={t.profileFullbody}
          loading={loading || (!!bodyUrl && body.status === 'loading')}
          onError={body.onError}
          url={body.src}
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

      {!loading && (loadFailed || failedPortrait || body.status === 'failed') ? (
        <ErrorBanner
          className={styles.appearanceStatus}
          message={t.profileLoadFailed}
          onRetry={() => void retryLoad()}
          retryLabel={strings.common.retry}
        />
      ) : null}
      {working || error || avatar?.preparation_error || retryable ? (
        <div className={styles.appearanceStatus}>
          {working ? <CreationFeedback state="working" title={t.preparationWorking} /> : null}
          {error || avatar?.preparation_error ? (
            <CreationFeedback state="error" title={error || avatar?.preparation_error || ''} />
          ) : null}
          {retryable ? (
            <button className={BTN_SUBTLE} disabled={busy} onClick={() => void retryPreparation()} type="button">
              {t.preparationRetry}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
