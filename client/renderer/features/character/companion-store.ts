import { atom, computed } from 'nanostores'

import { log } from '@/shared/lib/log'
import { reportPreference } from '@/shared/lib/preference'
import {
  definePersistedEnum,
  persistString,
  registerCompanionStorageKey,
  registerStorageClearHandler,
  storedString
} from '@/shared/lib/storage'

import { hydratePersona } from './persona-store'
import { hydratePortrait } from './portrait-store'

export type CompanionLifecycle = 'unauthed' | 'onboarding' | 'ready'

const lifecyclePersisted = definePersistedEnum<CompanionLifecycle>({
  allowed: ['unauthed', 'ready', 'onboarding'] as const,
  fallback: 'unauthed',
  key: 'da.companion.lifecycle'
})

export const $companionLifecycle = lifecyclePersisted.$atom
export const setCompanionLifecycle = lifecyclePersisted.set

let companionHydration: Promise<void> | undefined

// 打扰偏好只约束主动行为。
export type DisturbanceTier = 'still' | 'normal' | 'autonomous'

export const DISTURBANCE_TIERS = ['still', 'normal', 'autonomous'] as const satisfies readonly DisturbanceTier[]
const DISTURBANCE_TIER_KEY = 'da.companion.disturbanceTier'

const userPreferredTierPersisted = definePersistedEnum<DisturbanceTier>({
  allowed: DISTURBANCE_TIERS,
  fallback: 'normal',
  key: DISTURBANCE_TIER_KEY,
  preserveOnLogout: true
})

export const $userPreferredTier = userPreferredTierPersisted.$atom

export const hydrateDisturbanceTier = userPreferredTierPersisted.set

export const $effectiveTierOverride = atom<DisturbanceTier | null>(null)

// 安静期限只存本机，登出和到期都不改档位偏好。
export const QUIET_MINUTES = 50
const QUIET_DURATION_MS = QUIET_MINUTES * 60_000
// 系统休眠期间计时器可能停走，按墙钟分段复查是否到期。
const QUIET_RECHECK_MS = 60_000
const QUIET_UNTIL_KEY = registerCompanionStorageKey('da.companion.quietUntil', { preserveOnLogout: true })

export const $quietUntil = atom<number | null>(null)

let quietTimer: ReturnType<typeof setTimeout> | null = null

// 系统时钟回拨时，读出的截止时间也不超过一个时长。
function readStoredQuietUntil(): number | null {
  const stored = storedString(QUIET_UNTIL_KEY)
  const until = stored === null ? Number.NaN : Number(stored)

  return Number.isFinite(until) ? Math.min(until, Date.now() + QUIET_DURATION_MS) : null
}

function applyQuietUntil(until: number | null): void {
  if (quietTimer) {
    clearTimeout(quietTimer)
    quietTimer = null
  }

  if (until !== null && until <= Date.now()) {
    persistString(QUIET_UNTIL_KEY, null)
    $quietUntil.set(null)

    return
  }

  $quietUntil.set(until)

  if (until !== null) {
    quietTimer = setTimeout(() => applyQuietUntil($quietUntil.get()), Math.min(until - Date.now(), QUIET_RECHECK_MS))
  }
}

function setQuietUntil(until: number | null): void {
  persistString(QUIET_UNTIL_KEY, until === null ? null : String(until))
  applyQuietUntil(until)
}

export function startQuiet(): void {
  setQuietUntil(Date.now() + QUIET_DURATION_MS)
}

export function endQuiet(): void {
  setQuietUntil(null)
}

// 先保存偏好再结束临时安静，避免跨窗口同步时短暂按旧偏好生效。
export function selectDisturbanceTier(tier: DisturbanceTier): void {
  hydrateDisturbanceTier(tier)
  reportPreference('companion.disturbance_preference', tier)
  endQuiet()
}

// storage 事件的 key 为 null 时，全部偏好失效。
export function syncDisturbanceFromStorage(key: string | null): void {
  if (key === DISTURBANCE_TIER_KEY || key === null) {
    userPreferredTierPersisted.reload()
  }

  if (key === QUIET_UNTIL_KEY || key === null) {
    applyQuietUntil(readStoredQuietUntil())
  }
}

applyQuietUntil(readStoredQuietUntil())

// 手动静止与临时安静是硬锁定，override 只在两者都不成立时生效。
export const $effectiveTier = computed(
  [$userPreferredTier, $effectiveTierOverride, $quietUntil],
  (preferred, override, quietUntil) =>
    preferred === 'still' || quietUntil !== null ? 'still' : (override ?? preferred)
)

export const $spriteConversation = atom<'idle' | 'listening' | 'thinking' | 'working'>('idle')
export const $spriteDisconnected = atom(false)
export const $spriteSpeaking = atom(false)
const $interacting = atom(false)
const $typing = atom(false)

// 交互结束时按当前活动恢复，不能回放拖拽开始时的旧状态。
export const $spriteState = computed(
  [$interacting, $spriteDisconnected, $spriteSpeaking, $spriteConversation, $typing],
  (interacting, disconnected, speaking, conversation, typing) => {
    if (interacting) {
      return 'interacting'
    }

    if (disconnected) {
      return 'disconnected'
    }

    if (speaking) {
      return 'speaking'
    }

    return typing && conversation === 'idle' ? 'working' : conversation
  }
)

let interactionTimer: ReturnType<typeof setTimeout> | undefined
let activityResetTimer: ReturnType<typeof setTimeout> | undefined
let activityCounter = 0

// 拖拽按住时不设期限，释放、点击和长按按各自的反馈时长结束。
export function holdInteracting(durationMs?: number): void {
  clearTimeout(interactionTimer)
  $interacting.set(true)

  if (durationMs !== undefined) {
    interactionTimer = setTimeout(() => $interacting.set(false), durationMs)
  }
}

export function reportUserActivity(): void {
  const current = $spriteState.get()

  if (current !== 'idle' && current !== 'working') {
    return
  }

  if (++activityCounter >= 6 && current === 'idle') {
    $typing.set(true)
  }

  clearTimeout(activityResetTimer)
  activityResetTimer = setTimeout(() => {
    activityCounter = 0
    $typing.set(false)
  }, 10000)
}

// 只有精灵窗上报生效档位，不回写用户偏好。
export function pushEffectiveDisturbanceTier(tier: DisturbanceTier): void {
  reportPreference('companion.disturbance_tier', tier)
}

export function ensureCompanionHydrated(): Promise<void> {
  if (!companionHydration) {
    const task = Promise.allSettled([hydratePersona(), hydratePortrait()])
      .then(results => {
        for (const result of results) {
          if (result.status === 'rejected') {
            log.warn('companion-store', 'ensureCompanionHydrated failed', result.reason)
          }
        }
      })
      .finally(() => {
        if (companionHydration === task) {
          companionHydration = undefined
        }
      })

    companionHydration = task
  }

  return companionHydration
}

registerStorageClearHandler(() => {
  clearTimeout(interactionTimer)
  clearTimeout(activityResetTimer)
  companionHydration = undefined
  activityCounter = 0
  $typing.set(false)
  $interacting.set(false)
  $spriteDisconnected.set(false)
  $spriteSpeaking.set(false)
  $spriteConversation.set('idle')
  $effectiveTierOverride.set(null)
})
