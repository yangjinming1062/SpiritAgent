import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useEffect } from 'react'

import { captureAuthScope, sharedAccountRead } from '@/shared/lib/authed-api'
import { log } from '@/shared/lib/log'
import { requestResource } from '@/shared/lib/resource-request'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { $auth } from '@/shared/store/auth'
import { getStrings } from '@/shared/strings'
import type { SpiritAgentConfigResponse } from '@protocol'

import { isRecord } from '../../../../shared/is-record'

const initial = { seconds: 60, loading: true, failed: false }
const $recordingLimit = atom(initial)

registerStorageClearHandler(() => {
  configRead.invalidate()
  $recordingLimit.set(initial)
})

function checked(value: unknown): SpiritAgentConfigResponse {
  if (!isRecord(value) || !validGroups(value)) {
    throw new Error(getStrings().common.operationFailed)
  }

  return value
}

function validGroups(config: Record<string, unknown>) {
  const { agent, voice, chat } = config
  const optional = (n: unknown) => n === undefined || Number.isFinite(n)

  return (
    (voice === undefined ||
      (isRecord(voice) &&
        (voice.max_recording_seconds === undefined ||
          (typeof voice.max_recording_seconds === 'number' &&
            voice.max_recording_seconds >= 0 &&
            voice.max_recording_seconds * 1000 <= 2_147_483_647)))) &&
    (agent === undefined ||
      (isRecord(agent) &&
        optional(agent.temperature) &&
        (agent.enable_background_review === undefined || typeof agent.enable_background_review === 'boolean') &&
        (agent.reasoning_effort === undefined || typeof agent.reasoning_effort === 'string'))) &&
    (chat === undefined ||
      (isRecord(chat) &&
        optional(chat.context_compression_threshold) &&
        optional(chat.compression_temperature) &&
        optional(chat.title_generation_temperature) &&
        (chat.enable_context_compression === undefined || typeof chat.enable_context_compression === 'boolean')))
  )
}

function applyLimit(config: SpiritAgentConfigResponse) {
  $recordingLimit.set({
    seconds: config.voice?.max_recording_seconds ?? initial.seconds,
    failed: false,
    loading: false
  })
}

const configRead = sharedAccountRead(async current => {
  const response = await requestResource('config.get_config')
  const config = checked(response?.config)

  if (current()) {
    applyLimit(config)
  }

  return config
})

export const getSpiritAgentConfig = configRead.read

export async function saveSpiritAgentConfig(config: SpiritAgentConfigResponse) {
  const result = await requestResource('config.put_config', { body: { config: { ...config } } })
  const saved = checked(result?.config)

  // 部分更新仍返回完整配置，缺少提交字段不能显示为已保存。
  for (const [key, fields] of Object.entries(config)) {
    const group = result.config[key]

    if (!isRecord(group) || Object.entries(fields).some(([name, value]) => group[name] !== value)) {
      throw new Error(getStrings().common.operationFailed)
    }
  }

  if (config.voice) {
    configRead.invalidate()
    applyLimit(saved)
  }

  return { config: saved }
}

function refreshLimit() {
  const current = captureAuthScope()

  if (!current) {
    return
  }

  const load = { ...$recordingLimit.get(), loading: true, failed: false }
  $recordingLimit.set(load)
  void getSpiritAgentConfig().catch(error => {
    if (current() && $recordingLimit.get() === load) {
      log.warn('voice-recorder', 'Could not load recording limit', error)
      $recordingLimit.set({ ...load, loading: false, failed: true })
    }
  })
}

export function useRecordingLimit(active: boolean) {
  const auth = useStore($auth)
  const sessionId = auth.kind === 'authenticated' ? auth.snapshot.sessionId : null
  const limit = useStore($recordingLimit)
  useEffect(() => {
    if (active && sessionId) {
      refreshLimit()
    }
  }, [active, sessionId])

  return { ...limit, retry: refreshLimit }
}
