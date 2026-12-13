import { atom } from 'nanostores'

import { hydrateManualReduceTransparency } from '@/shared/lib/apply-no-blur'
import { captureAuthScope } from '@/shared/lib/authed-api'
import { reportPreference } from '@/shared/lib/preference'
import {
  accountStorageKey,
  definePersistedBoolean,
  definePersistedEnum,
  persistString,
  registerCompanionStorageKey,
  registerStorageClearHandler,
  registerStorageRestoreHandler,
  storedString
} from '@/shared/lib/storage'
import { preferencesApi } from '@/shared/platform/desktop'
import { $auth } from '@/shared/store/auth'
import { applyLocale } from '@/shared/store/locale'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import type { DesktopPrefsHydrated } from '@ipc/contracts'

import { hydrateDisturbanceTier, syncDisturbanceFromStorage } from './companion-store'

// 回应偏好同步到后端供模型选择消息类型，不控制客户端合成或播放。
export type ResponsePreference = 'text' | 'voice'

const COMPANION_VOICE_ID_STORAGE_KEY = registerCompanionStorageKey('da.companion.voiceId')
const RESPONSE_PREFERENCE_STORAGE_KEY = 'da.companion.responsePreference'
const AUTOPLAY_VOICE_STORAGE_KEY = 'da.companion.autoplayVoice'

export const $companionVoiceId = atom<string>(storedString(COMPANION_VOICE_ID_STORAGE_KEY) ?? '')

const responsePreferencePersisted = definePersistedEnum<ResponsePreference>({
  allowed: ['text', 'voice'],
  fallback: 'text',
  key: RESPONSE_PREFERENCE_STORAGE_KEY
})

export const $responsePreference = responsePreferencePersisted.$atom

export function setCompanionVoiceId(voice: string): void {
  cacheCompanionVoiceId(voice)
  reportPreference('companion.voice_id', voice)
}

function cacheCompanionVoiceId(voice: string): void {
  $companionVoiceId.set(voice)
  persistString(COMPANION_VOICE_ID_STORAGE_KEY, voice || null)
}

export async function applyServerCompanionVoiceId(voice: string): Promise<void> {
  const auth = $auth.get()

  if (auth.kind !== 'authenticated') {
    return
  }

  const current = captureAuthScope()

  const applied = await preferencesApi().prefs.applyServerVoice({
    accountId: auth.snapshot.accountId,
    authSessionId: auth.snapshot.sessionId,
    voiceId: voice
  })

  if (applied !== true && current?.()) {
    throw new Error(getStrings().notifications.errors.preferenceFailed)
  }
}

export function setResponsePreference(mode: ResponsePreference): void {
  responsePreferencePersisted.set(mode)
  reportPreference('companion.response_preference', mode)
}

registerStorageClearHandler(() => {
  $companionVoiceId.set('')
})

registerStorageRestoreHandler(() => {
  $companionVoiceId.set(storedString(COMPANION_VOICE_ID_STORAGE_KEY) ?? '')
})

const autoplayVoice = definePersistedBoolean({ key: AUTOPLAY_VOICE_STORAGE_KEY, fallback: true })
export const $autoplayVoice = autoplayVoice.$atom

export function setAutoplayVoice(value: boolean): void {
  autoplayVoice.set(value)
  reportPreference('companion.autoplay_voice', value)
}

export function initCompanionPrefsSync(): () => void {
  const onStorage = (event: StorageEvent): void => {
    if (event.key === accountStorageKey(COMPANION_VOICE_ID_STORAGE_KEY) || event.key === null) {
      $companionVoiceId.set(storedString(COMPANION_VOICE_ID_STORAGE_KEY) ?? '')
    }

    if (event.key === accountStorageKey(AUTOPLAY_VOICE_STORAGE_KEY) || event.key === null) {
      autoplayVoice.reload()
    }

    if (event.key === accountStorageKey(RESPONSE_PREFERENCE_STORAGE_KEY) || event.key === null) {
      responsePreferencePersisted.reload()
    }

    syncDisturbanceFromStorage(event.key)
  }

  // 发送消息直接读取偏好；监听生命周期不能依赖设置面板是否订阅 atom。
  responsePreferencePersisted.reload()
  window.addEventListener('storage', onStorage)

  let pending: DesktopPrefsHydrated | null = null

  const applyHydrated = (): void => {
    const auth = $auth.get()

    if (!pending || auth.kind !== 'authenticated' || pending.accountId !== auth.snapshot.accountId) {
      return
    }

    const { companion, language } = pending
    pending = null

    if (language !== undefined) {
      applyLocale(language)
    }

    if (typeof companion.autoplay_voice === 'boolean') {
      autoplayVoice.set(companion.autoplay_voice)
    }

    if (typeof companion.voice_id === 'string') {
      cacheCompanionVoiceId(companion.voice_id)
    }

    if (companion.response_preference === 'text' || companion.response_preference === 'voice') {
      responsePreferencePersisted.set(companion.response_preference)
    }

    if (typeof companion.reduce_transparency === 'boolean') {
      hydrateManualReduceTransparency(companion.reduce_transparency)
    }

    // 打扰档位：只回写用户偏好（跨端恢复，不结束本机临时安静）；生效档位（companion.disturbance_tier）是设备派生值，供后端闸门消费，不回写本地——活动循环本地重算。
    const tier = companion.disturbance_preference

    if (tier === 'still' || tier === 'normal' || tier === 'autonomous') {
      hydrateDisturbanceTier(tier)
    }
  }

  // 配置广播可先于鉴权广播到达；等目标账户的本地存储切换完成再应用。
  const unsubscribeAuth = $auth.listen(applyHydrated)

  const unsubscribe = preferencesApi().onPrefsHydrated(payload => {
    if (payload.accountId === null) {
      if (payload.language !== undefined && $auth.get().kind === 'unauthenticated') {
        applyLocale(payload.language)
      }

      return
    }

    pending =
      pending?.accountId === payload.accountId
        ? {
            ...payload,
            language: payload.language === undefined ? pending.language : payload.language,
            companion: { ...pending.companion, ...payload.companion }
          }
        : payload
    applyHydrated()
  })

  const stopErrors = preferencesApi().onPrefsSyncFailed(accountId => {
    const auth = $auth.get()

    if (auth.kind === 'authenticated' && auth.snapshot.accountId === accountId) {
      notify({ kind: 'warning', message: getStrings().notifications.errors.preferenceSyncFailed })
    }
  })

  return () => {
    unsubscribeAuth()
    unsubscribe()
    stopErrors()
    window.removeEventListener('storage', onStorage)
  }
}
