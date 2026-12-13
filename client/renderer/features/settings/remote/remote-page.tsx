import { IconDeviceMobile } from '@tabler/icons-react'
import { QRCodeSVG } from 'qrcode.react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { sharedAccountRead } from '@/shared/lib/authed-api'
import { failureText } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { notify, notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import {
  BTN_GHOST,
  BTN_PRIMARY,
  BTN_SUBTLE,
  ConfirmDialog,
  CopyButton,
  ErrorBanner,
  ListRow,
  Pager,
  Placeholder,
  SettingsSubsection,
  Spinner
} from '@/ui'
import type { RemoteDevice, RemotePairing } from '@protocol'

import { isResourceId } from '../../../../../shared/resource-id'
import { useLoginPoll, useVisibleSettings, validExpiry } from '../use-login-poll'

const DEVICES_REFRESH_MS = 15000
const PAGE_SIZE = 30

function validDevices(items: RemoteDevice[]) {
  const ids = new Set<string>()

  return (
    Array.isArray(items) &&
    items.every(item => {
      if (!isResourceId(item?.id) || ids.has(item.id)) {
        return false
      }

      ids.add(item.id)

      return (
        typeof item.name === 'string' &&
        !!item.name &&
        validExpiry(item.last_seen_at) &&
        validExpiry(item.expires_at) &&
        validExpiry(item.created_at)
      )
    })
  )
}

function validPairing(value: RemotePairing): boolean {
  return (
    isResourceId(value?.id) &&
    validExpiry(value.expires_at) &&
    ['pending', 'paired', 'expired', 'cancelled'].includes(value.state)
  )
}

function validLink(raw: string | null | undefined): raw is string {
  if (typeof raw !== 'string' || raw.length > 1024 || !URL.canParse(raw)) {
    return false
  }

  const link = new URL(raw)

  return (
    (link.protocol === 'https:' || link.protocol === 'http:') &&
    !link.username &&
    !link.password &&
    !link.search &&
    link.pathname === '/remote/' &&
    /^#token=[\w-]{32,128}$/.test(link.hash)
  )
}

const Code = memo(function Code({ url }: { url: string }) {
  return <QRCodeSVG className="size-full" level="M" marginSize={4} size={224} value={url} />
})

export function RemotePage(): React.JSX.Element {
  const dict = useStrings()
  const t = dict.settings.remote
  const active = useVisibleSettings()
  const begin = useAsyncGuard()
  const [devices, setDevices] = useState<RemoteDevice[] | null>(null)
  const [page, setPage] = useState(0)
  const [pairing, setPairing] = useState<RemotePairing | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [revokeTarget, setRevokeTarget] = useState<string | null>(null)
  const revision = useRef(0)
  const submitting = useRef(false)

  const listing = useMemo(
    () =>
      sharedAccountRead(async current => {
        const live = begin()

        try {
          const result = await requestResource('remote.list_remote_devices')

          if (!validDevices(result?.items)) {
            throw new Error(t.loadFailed)
          }

          if (current() && live()) {
            setDevices(result.items)
            setLoadError('')
            setPage(previous => Math.max(0, Math.min(previous, Math.ceil(result.items.length / PAGE_SIZE) - 1)))

            return result.items
          }
        } catch (cause) {
          if (current() && live()) {
            setLoadError(failureText(cause, t.loadFailed))
          }
        }

        return null
      }),
    [begin, t.loadFailed]
  )

  useEffect(() => {
    if (!active) {
      return
    }

    const refresh = () => void listing.read()
    refresh()
    const timer = window.setInterval(refresh, DEVICES_REFRESH_MS)
    window.addEventListener('focus', refresh)

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      listing.invalidate()
    }
  }, [active, listing])

  function reloadDevices() {
    listing.invalidate()

    return listing.read()
  }

  function apply(next: RemotePairing) {
    setPairing(next)
    setPollError('')

    if (next.state === 'paired') {
      notify({ kind: 'success', message: t.paired })
      void reloadDevices()
    }
  }

  // 配对链接只取自创建响应。状态查询不能替换授权码或把它带入下一次配对。
  async function check(original: RemotePairing) {
    const next = await requestResource('remote.pairing_status', { path: { pairing_id: original.id } })

    if (!validPairing(next) || next.id !== original.id) {
      throw new Error(t.pollFailed)
    }

    return { ...next, url: next.state === 'pending' ? original.url : null }
  }

  const remaining = useLoginPoll(
    pairing?.state === 'pending' ? pairing.id : undefined,
    pairing?.expires_at,
    busy || !!pollError,
    async current => {
      if (!pairing) {
        return
      }

      const request = revision.current
      const next = await check(pairing)

      if (current() && revision.current === request) {
        apply(next)
      }
    },
    cause => setPollError(failureText(cause, t.pollFailed)),
    5
  )

  const pending = pairing?.state === 'pending'
  const showCode = pending && remaining > 0
  const pendingStatus = showCode ? t.qrPrompt : !pollError && t.confirming
  const pairingStatus = pairing && (pairing.state === 'pending' ? pendingStatus : t[pairing.state])

  async function update(cancel = false) {
    if (submitting.current || (cancel && !pairing)) {
      return
    }

    const current = begin()
    submitting.current = true
    const request = ++revision.current
    setBusy(true)
    setError('')
    setPollError('')

    if (!cancel) {
      setPairing(null)
    }

    try {
      let next: RemotePairing

      if (cancel && pairing) {
        let failed: unknown

        try {
          await requestResource('remote.cancel_pairing', { path: { pairing_id: pairing.id } })
        } catch (cause) {
          failed = cause
        }

        if (!current()) {
          return
        }

        next = await check(pairing)

        if (next.state === 'pending') {
          throw failed ?? new Error(t.cancelFailed)
        }
      } else {
        next = await requestResource('remote.create_pairing')

        if (!validPairing(next) || (next.state === 'pending' && !validLink(next.url))) {
          throw new Error(t.connectFailed)
        }
      }

      if (current() && revision.current === request) {
        apply(next)
      }
    } catch (cause) {
      if (current() && revision.current === request) {
        setError(failureText(cause, cancel ? t.cancelFailed : t.connectFailed))
      }
    } finally {
      submitting.current = false

      if (current()) {
        setBusy(false)
      }
    }
  }

  async function revoke() {
    if (!devices || !revokeTarget) {
      return
    }

    const current = begin()
    const all = revokeTarget === 'all'
    const removing = new Set(all ? devices.map(item => item.id) : [revokeTarget])
    let failed: unknown

    if (all) {
      revision.current++
      setPairing(null)
      setPollError('')
      setError('')
    }

    try {
      const ack = all
        ? await requestResource('remote.revoke_all_remote_devices')
        : await requestResource('remote.revoke_remote_device', { path: { device_id: revokeTarget } })

      if (!ack?.message) {
        failed = new Error(t.revokeFailed)
      }
    } catch (cause) {
      failed = cause
    }

    if (!current()) {
      return
    }

    const latest = await reloadDevices()

    if (!current()) {
      return
    }

    if (!latest || latest.some(device => removing.has(device.id))) {
      notifyError(failed ?? new Error(t.revokeFailed), t.revokeFailed)
      throw new Error(t.revokeFailed)
    }

    if (failed) {
      notify({ kind: 'warning', message: t.revokeUnconfirmed })
    }
  }

  const total = devices?.length ?? 0

  const rows = useMemo(() => {
    const formatTime = (value: string) => new Date(value).toLocaleString()

    return devices?.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(device => (
      <ListRow
        action={
          <button className={BTN_GHOST} disabled={!active} onClick={() => setRevokeTarget(device.id)} type="button">
            {t.revoke}
          </button>
        }
        description={
          <span>
            {t.lastSeen} {formatTime(device.last_seen_at)}
            <br />
            {t.expires} {formatTime(device.expires_at)}
          </span>
        }
        key={device.id}
        title={device.name}
      />
    ))
  }, [active, devices, page, t])

  return (
    <div className="space-y-6 text-strong">
      <div className="flex items-start gap-3">
        <IconDeviceMobile className="size-6 shrink-0 text-accent" />
        <div>
          <h2 className="text-lg font-semibold">{t.heading}</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">{t.intro}</p>
        </div>
      </div>
      <SettingsSubsection title={t.connect}>
        <div className="flex flex-col items-center gap-3 rounded-2xl border border-line-standard bg-fill-faint p-3 sm:p-5">
          {showCode && pairing.url ? (
            <div aria-label={t.connect} className="aspect-square w-full max-w-56 overflow-hidden rounded-xl bg-white">
              <Code url={pairing.url} />
            </div>
          ) : null}
          {pairingStatus && (
            <p aria-live="polite" className="text-center text-xs text-muted">
              {pairingStatus}
            </p>
          )}
          {showCode && <p className="text-xs tabular-nums text-faint">{t.expiry(remaining)}</p>}
          <ErrorBanner message={error} tone="danger" />
          {pending && (
            <ErrorBanner
              message={pollError}
              onRetry={() => setPollError('')}
              retryLabel={dict.common.retry}
              tone="danger"
            />
          )}
          <div className="flex flex-wrap justify-center gap-2">
            <button className={BTN_PRIMARY} disabled={busy || !active} onClick={() => void update()} type="button">
              {busy ? <Spinner /> : <IconDeviceMobile className="size-4" />}
              {pairing ? t.refreshCode : t.connect}
            </button>
            {showCode && pairing.url && (
              <>
                {!busy && active && (
                  <CopyButton
                    className={BTN_GHOST}
                    key={pairing.id}
                    label={t.copyLink}
                    text={pairing.url}
                    variant="text"
                  />
                )}
                <button
                  className={BTN_SUBTLE}
                  disabled={busy || !active}
                  onClick={() => void update(true)}
                  type="button"
                >
                  {t.cancelCode}
                </button>
              </>
            )}
          </div>
        </div>
      </SettingsSubsection>
      <SettingsSubsection intro={t.devicesIntro} title={t.devices}>
        <div className="flex flex-wrap justify-end gap-2">
          <button className={BTN_SUBTLE} disabled={!active} onClick={() => void listing.read()} type="button">
            {t.refresh}
          </button>
          {total > 0 && (
            <button
              className={BTN_GHOST}
              disabled={!active || busy}
              onClick={() => setRevokeTarget('all')}
              type="button"
            >
              {t.revokeAll}
            </button>
          )}
        </div>
        <ErrorBanner message={loadError} tone="danger" />
        {!loadError && !devices && <Spinner />}
        {!loadError && devices && !total && <Placeholder>{t.empty}</Placeholder>}
        {rows}
        <Pager
          hasMore={(page + 1) * PAGE_SIZE < total}
          onPageChange={setPage}
          page={page}
          total={total}
          totalPages={Math.ceil(total / PAGE_SIZE)}
        />
      </SettingsSubsection>
      <ConfirmDialog
        confirmLabel={t.revoke}
        description={t.revokeDescription}
        onConfirm={revoke}
        onOpenChange={open => {
          if (!open) {
            setRevokeTarget(null)
          }
        }}
        open={revokeTarget !== null && active}
        title={revokeTarget === 'all' ? t.revokeAllTitle : t.revokeTitle}
        variant="destructive"
      />
    </div>
  )
}
