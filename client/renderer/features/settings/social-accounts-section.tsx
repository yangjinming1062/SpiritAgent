import { useStore } from '@nanostores/react'
import { useEffect, useId, useRef, useState } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useAsyncLoader } from '@/shared/hooks/use-async-loader'
import { failureText } from '@/shared/lib/ipc-error'
import { requestResource } from '@/shared/lib/resource-request'
import { cn } from '@/shared/lib/utils'
import { $auth } from '@/shared/store/auth'
import { $locale } from '@/shared/store/locale'
import { useStrings } from '@/shared/strings'
import {
  BTN_DANGER,
  BTN_PRIMARY,
  BTN_SUBTLE,
  BusyButton,
  ErrorBanner,
  FIELD_LABEL,
  HINT_TEXT,
  INPUT_CLASS,
  Pill,
  SettingCard,
  SETTINGS_ROW_TITLE,
  SettingsSectionIntro,
  Spinner
} from '@/ui'

import type { ApiResponse } from '../../../../shared/api'
import { SOCIAL_PLATFORMS } from '../../../../shared/api.generated'

import { useLoginPoll, validExpiry } from './use-login-poll'

type SocialAccount = ApiResponse<'social_accounts.list_social_accounts'>['accounts'][number]
type SocialLogin = ApiResponse<'social_accounts.get_social_login'>
type SourceAction = 'save' | 'clear' | 'login' | 'check' | 'verify' | 'cancel'

function validSession(id: unknown) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{16,96}$/.test(id)
}

function validLogin(value: SocialLogin) {
  return (
    validSession(value?.session_id) &&
    validExpiry(value.expires_at) &&
    ['awaiting_scan', 'sms_required', 'verifying', 'verification_required', 'logged_in', 'expired'].includes(
      value.state
    ) &&
    (value.verification_error === null || value.verification_error === 'invalid_code')
  )
}

function validAccount(account: SocialAccount) {
  return (
    account &&
    Object.hasOwn(SOCIAL_PLATFORMS, account.platform) &&
    SOCIAL_PLATFORMS[account.platform].auth_kind === account.auth_kind &&
    typeof account.configured === 'boolean' &&
    ['unconfigured', 'configured', 'login_required'].includes(account.state) &&
    (account.login === null || (account.auth_kind === 'qr' && validLogin(account.login)))
  )
}

async function readAccounts() {
  const { accounts } = await requestResource('social_accounts.list_social_accounts')

  if (
    !Array.isArray(accounts) ||
    accounts.length !== Object.keys(SOCIAL_PLATFORMS).length ||
    !accounts.every(validAccount) ||
    new Set(accounts.map(item => item.platform)).size !== accounts.length
  ) {
    throw new Error('Invalid social accounts')
  }

  return accounts
}

export function SocialAccountsSection(): React.JSX.Element | null {
  const auth = useStore($auth)
  const active = usePanelActivity()

  return active && auth.kind === 'authenticated' ? <SocialAccountsSession key={auth.snapshot.sessionId} /> : null
}

function SocialAccountsSession(): React.JSX.Element {
  const t = useStrings().settings.socialAccounts
  const loader = useAsyncLoader(readAccounts)

  const update = (account: SocialAccount) => {
    loader.setData(rows => rows?.map(row => (row.platform === account.platform ? account : row)) ?? null)
  }

  return (
    <section className="space-y-3">
      <SettingsSectionIntro hint={t.hint} title={t.title} />
      {loader.isLoading && <Spinner />}
      <ErrorBanner message={loader.error ? t.loadFailed : ''} onRetry={loader.reload} retryLabel={t.retry} />
      {loader.data?.map(account => (
        <SocialAccountCard account={account} key={account.platform} onUpdate={update} />
      ))}
    </section>
  )
}

function SocialAccountCard({
  account,
  onUpdate
}: {
  account: SocialAccount
  onUpdate: (account: SocialAccount) => void
}): React.JSX.Element {
  const t = useStrings().settings.socialAccounts
  const locale = useStore($locale)
  const begin = useAsyncGuard()
  const id = useId()
  const submitting = useRef(false)
  const operationRevision = useRef(0)
  const [busy, setBusy] = useState<SourceAction | null>(null)
  const [error, setError] = useState('')
  const [credentials, setCredentials] = useState('')
  const [code, setCode] = useState('')
  const [qrImage, setQrImage] = useState<string | null>(null)
  const [pollingStopped, setPollingStopped] = useState(false)
  const { login, platform } = account
  const platformName = SOCIAL_PLATFORMS[platform].labels[locale]
  const sessionId = login?.session_id
  const loggedIn = login?.state === 'logged_in'
  const pending = login && ['awaiting_scan', 'sms_required', 'verifying'].includes(login.state)

  function applyLogin(result: SocialLogin) {
    if (!validLogin(result) || result.session_id !== sessionId) {
      throw new Error(t.operationFailed)
    }

    setPollingStopped(false)

    if (result.state !== 'sms_required') {
      setCode('')
    }

    // 后端仅在平台凭证落库后报告登录成功。
    onUpdate(
      result.state === 'logged_in'
        ? { ...account, configured: true, state: 'configured', login: result }
        : { ...account, login: result }
    )
  }

  const getLogin = (session_id: string) =>
    requestResource('social_accounts.get_social_login', { path: { platform, session_id } })

  const remaining = useLoginPoll(
    pending ? sessionId : undefined,
    login?.expires_at,
    !!busy || pollingStopped,
    async current => {
      if (!sessionId) {
        return
      }

      const revision = operationRevision.current
      const result = await getLogin(sessionId)

      if (current() && operationRevision.current === revision) {
        applyLogin(result)
      }
    },
    cause => {
      setError(failureText(cause, t.operationFailed))
      setPollingStopped(true)
    }
  )

  const waiting = pending && remaining > 0
  const loginStatus = pending && !remaining ? !pollingStopped && t.confirming : login && t.loginStates[login.state]

  useEffect(() => {
    if (!waiting) {
      setQrImage(null)
      setCode('')
    }
  }, [waiting])

  const runAction = async <T,>(
    action: SourceAction,
    request: () => Promise<T>,
    apply: (value: T) => void
  ): Promise<void> => {
    if (submitting.current) {
      return
    }

    submitting.current = true
    operationRevision.current += 1
    const isLive = begin()
    setBusy(action)
    setError('')

    if (action === 'login') {
      setQrImage(null)
      setCode('')
      onUpdate({ ...account, login: null })
    }

    try {
      const result = await request()

      if (isLive()) {
        apply(result)
      }
    } catch (err) {
      if (isLive()) {
        setError(failureText(err, t.operationFailed))
      }
    } finally {
      submitting.current = false

      if (isLive()) {
        setBusy(null)
      }
    }
  }

  const applyAccount = (result: SocialAccount, required?: SocialAccount['state']): void => {
    if (
      !validAccount(result) ||
      result.platform !== platform ||
      result.login !== null ||
      (required && (result.state !== required || result.configured !== (required === 'configured')))
    ) {
      throw new Error(t.operationFailed)
    }

    setCredentials('')
    setCode('')
    setQrImage(null)
    setPollingStopped(false)
    onUpdate(result)
  }

  const saveCredentials = (): Promise<void> =>
    runAction(
      'save',
      () =>
        requestResource('social_accounts.put_social_credentials', {
          path: { platform },
          body: { credentials }
        }),
      result => applyAccount(result, 'configured')
    )

  const clearConnection = (): Promise<void> =>
    runAction(
      'clear',
      () => requestResource('social_accounts.clear_social_account', { path: { platform } }),
      result => applyAccount(result, 'unconfigured')
    )

  const startLogin = (): Promise<void> =>
    runAction(
      'login',
      () => requestResource('social_accounts.start_social_login', { path: { platform } }),
      result => {
        if (
          !validSession(result?.session_id) ||
          !validExpiry(result.expires_at) ||
          typeof result.image !== 'string' ||
          !result.image.startsWith('data:image/png;base64,') ||
          result.image.length > 700000
        ) {
          throw new Error(t.operationFailed)
        }

        setPollingStopped(false)
        setQrImage(result.image)
        onUpdate({
          ...account,
          login: {
            session_id: result.session_id,
            state: 'awaiting_scan',
            expires_at: result.expires_at,
            verification_error: null
          }
        })
      }
    )

  const checkLogin = () => sessionId && runAction('check', () => getLogin(sessionId), applyLogin)

  const cancelLogin = (): Promise<void> =>
    sessionId
      ? runAction(
          'cancel',
          () =>
            requestResource('social_accounts.cancel_social_login', {
              path: { platform, session_id: sessionId }
            }),
          applyAccount
        )
      : Promise.resolve()

  const verifyLogin = (): Promise<void> => {
    if (!sessionId || !/^[0-9]{6}$/.test(code)) {
      return Promise.resolve()
    }

    const submittedCode = code
    setCode('')

    return runAction(
      'verify',
      () =>
        requestResource('social_accounts.verify_social_login', {
          path: { platform, session_id: sessionId },
          body: { code: submittedCode }
        }),
      applyLogin
    )
  }

  return (
    <SettingCard divided={false}>
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className={SETTINGS_ROW_TITLE}>{platformName}</h4>
          <Pill tone={account.state === 'login_required' ? 'warning' : account.configured ? 'accent' : 'muted'}>
            {t.states[account.state]}
          </Pill>
        </div>
        {account.auth_kind === 'cookie' ? (
          <form
            onSubmit={event => {
              event.preventDefault()
              void saveCredentials()
            }}
          >
            <label className={FIELD_LABEL} htmlFor={`${id}-credentials`}>
              {t.cookieLabel}
            </label>
            <textarea
              autoCapitalize="none"
              autoComplete="off"
              className={cn(INPUT_CLASS, 'min-h-24 resize-y font-mono')}
              disabled={Boolean(busy)}
              id={`${id}-credentials`}
              maxLength={30000}
              onChange={event => setCredentials(event.currentTarget.value)}
              placeholder={t.cookiePlaceholder}
              rows={3}
              spellCheck={false}
              value={credentials}
            />
            <p className={cn(HINT_TEXT, 'mt-1')}>{t.cookieHint}</p>
            <BusyButton
              busy={busy === 'save'}
              busyLabel={t.saving}
              className={cn(BTN_PRIMARY, 'mt-3')}
              disabled={Boolean(busy) || !credentials.trim()}
              type="submit"
            >
              {t.save}
            </BusyButton>
          </form>
        ) : null}
        {account.auth_kind === 'qr' ? (
          <div className="space-y-3">
            <p className={HINT_TEXT}>{t.qrHint(platformName)}</p>
            {qrImage && waiting ? (
              <img
                alt={t.qrAlt(platformName)}
                className="aspect-square h-auto w-48 max-w-full rounded-lg bg-white p-2 object-contain"
                height={192}
                onError={() => {
                  setQrImage(null)
                  setError(t.operationFailed)
                }}
                src={qrImage}
                width={192}
              />
            ) : null}
            {loginStatus ? (
              <p aria-live="polite" className="text-xs text-body" role="status">
                {loginStatus}
              </p>
            ) : null}
            {waiting && !qrImage ? <p className={HINT_TEXT}>{t.qrResumed}</p> : null}
            {waiting ? <p className={HINT_TEXT}>{t.expiresIn(remaining)}</p> : null}
            {login?.state === 'sms_required' && waiting ? (
              <form
                className="space-y-2"
                onSubmit={event => {
                  event.preventDefault()
                  void verifyLogin()
                }}
              >
                <label className={FIELD_LABEL} htmlFor={`${id}-code`}>
                  {t.codeLabel}
                </label>
                <p className={HINT_TEXT}>{t.codeHint}</p>
                <div className="flex flex-wrap gap-2">
                  <input
                    autoComplete="one-time-code"
                    className={cn(INPUT_CLASS, 'max-w-40')}
                    disabled={Boolean(busy)}
                    id={`${id}-code`}
                    inputMode="numeric"
                    maxLength={6}
                    minLength={6}
                    onChange={event => setCode(event.currentTarget.value.replace(/[^0-9]/g, ''))}
                    pattern="[0-9]{6}"
                    required
                    type="text"
                    value={code}
                  />
                  <BusyButton
                    busy={busy === 'verify'}
                    busyLabel={t.submittingCode}
                    className={BTN_PRIMARY}
                    disabled={Boolean(busy) || !/^[0-9]{6}$/.test(code)}
                    type="submit"
                  >
                    {t.submitCode}
                  </BusyButton>
                </div>
                {login.verification_error === 'invalid_code' ? (
                  <p className="text-xs text-danger-fg" role="alert">
                    {t.invalidCode}
                  </p>
                ) : null}
              </form>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <BusyButton
                busy={busy === 'login'}
                busyLabel={t.refreshing}
                className={BTN_PRIMARY}
                disabled={Boolean(busy)}
                onClick={() => void startLogin()}
              >
                {login ? t.refreshQr : t.login}
              </BusyButton>
              {sessionId && login?.state !== 'expired' && !loggedIn ? (
                <>
                  <BusyButton
                    busy={busy === 'check'}
                    className={BTN_SUBTLE}
                    disabled={Boolean(busy)}
                    onClick={() => void checkLogin()}
                  >
                    {t.check}
                  </BusyButton>
                  <BusyButton
                    busy={busy === 'cancel'}
                    busyLabel={t.canceling}
                    className={BTN_SUBTLE}
                    disabled={Boolean(busy)}
                    onClick={() => void cancelLogin()}
                  >
                    {t.cancel}
                  </BusyButton>
                </>
              ) : null}
            </div>
          </div>
        ) : null}
        {account.configured || account.state === 'login_required' ? (
          <BusyButton
            busy={busy === 'clear'}
            busyLabel={t.clearing}
            className={BTN_DANGER}
            disabled={Boolean(busy)}
            onClick={() => void clearConnection()}
          >
            {t.clear}
          </BusyButton>
        ) : null}
        <ErrorBanner message={error} />
        {pollingStopped && pending ? <p className={HINT_TEXT}>{t.pollingStopped}</p> : null}
      </div>
    </SettingCard>
  )
}
