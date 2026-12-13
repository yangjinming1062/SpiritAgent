import crypto from 'node:crypto'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { WebContents } from 'electron'

import type { DesktopMediaBytes, MediaTtsPayload } from '@ipc/contracts'
import { trimOldest } from '@runtime'

import { hasText } from '../../../shared/validation'
import { isAccountId } from '../../shared/accounts'
import type { BackendHttp } from '../backend/http'
import * as store from '../shared/lib/runner-config-store'

import { createAccountQueue } from './account-queue'
import type { createBackendCaller } from './connection'
import { type CachedAsset, createMediaRecords } from './media-record'

const MAX_TEXT_CHARS = 4000
const MIN_INTERVAL_MS = 750
const MAX_CLOUD_REQUESTS = 9
const CACHE_TTL_MS = 10 * 60 * 1000

interface Clip extends CachedAsset {
  expiresAt: number
  saved: boolean
}

interface SpeechOptions {
  spiritagentHome: string
  invokeApi: BackendHttp['invoke']
  callBackend: ReturnType<typeof createBackendCaller>
  log: (message: string) => void
}

interface Synthesis {
  promise: Promise<DesktopMediaBytes>
  controller: AbortController
  users: number
}

function checkRequest({ text, voice, persist, requestId }: MediaTtsPayload) {
  if (
    !hasText(requestId) ||
    typeof persist !== 'boolean' ||
    typeof voice !== 'string' ||
    (persist && !/^[^:\s]+:.+$/u.test(voice)) ||
    !hasText(text) ||
    text.length > MAX_TEXT_CHARS * 2 ||
    (text.length > MAX_TEXT_CHARS && Array.from(text).length > MAX_TEXT_CHARS)
  ) {
    throw new Error('Invalid speech request')
  }
}

// 跳过 ID3v2 标签及填充。至少要有一帧的空间，最终解码仍由播放器负责。
function hasMpegAudio(buffer: Buffer) {
  let offset = 0

  if (buffer.toString('latin1', 0, 3) === 'ID3') {
    if (buffer.length < 10) {
      return false
    }

    for (const byte of buffer.subarray(6, 10)) {
      if (byte > 127) {
        return false
      }

      offset = offset * 128 + byte
    }

    offset += 10
  }

  while (buffer[offset] === 0) {
    offset++
  }

  return buffer.length - offset >= 24 && buffer[offset] === 255 && (buffer[offset + 1] & 224) === 224
}

function selectedVoice(headers: Headers, voice: string) {
  // 目录变化后后端可能改用默认音色，试听不能将替代声音保存到所选项。
  try {
    return decodeURIComponent(headers.get('x-voice-used') ?? '') === voice.slice(voice.indexOf(':') + 1)
  } catch {
    return false
  }
}

export function createSpeechService({ spiritagentHome, invokeApi, callBackend, log }: SpeechOptions) {
  const directory = (accountId: string) => {
    if (!isAccountId(accountId)) {
      throw new Error('Invalid speech cache account')
    }

    return path.join(spiritagentHome, 'audio', 'tts-cache', accountId)
  }

  const disk = createAccountQueue()

  function open(accountId: string, lifetime: AbortSignal, assertCurrent: () => void) {
    const folder = directory(accountId)
    const records = createMediaRecords()
    const cache = new Map<string, Clip>()
    const pending = new Map<string, Synthesis>()
    const requests = new Map<WebContents, Map<string, () => void>>()
    const queue = new Map<AbortSignal, () => void>()
    let lastRequest = -Infinity

    async function synthesizeOnline(
      sender: WebContents,
      { text, voice, persist }: MediaTtsPayload,
      language: string,
      signal: AbortSignal
    ): Promise<Clip> {
      signal.throwIfAborted()

      if (queue.size >= MAX_CLOUD_REQUESTS) {
        throw new Error('TTS is busy: queue is full')
      }

      // 供应商可能长时间未返回。被取消的试听立即退出队列，不能占用后续名额。
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          queue.delete(signal)
          reject(signal.reason)
        }

        queue.set(signal, () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        })

        if (queue.size === 1) {
          resolve()
        } else {
          signal.addEventListener('abort', cancel, { once: true })
        }
      })

      try {
        signal.throwIfAborted()
        const wait = lastRequest + MIN_INTERVAL_MS - performance.now()

        if (wait > 0) {
          await delay(wait, undefined, { signal })
        }

        signal.throwIfAborted()

        assertCurrent()

        return await callBackend(sender, async ({ baseUrl, token }) => {
          let mime = ''
          let size: string | null = null
          lastRequest = performance.now()

          const bytes = await invokeApi(
            baseUrl,
            token ?? undefined,
            'media.text_to_speech',
            { body: { text, voice, language } },
            {
              signal,
              timeoutMs: 0,
              onResponse: async response => {
                const { headers } = response
                mime = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? ''

                if ((headers.get('content-encoding') ?? 'identity').toLowerCase() === 'identity') {
                  size = headers.get('content-length')
                }

                if (
                  response.status !== 200 ||
                  headers.has('content-range') ||
                  !/^audio\/[\w.+-]+$/.test(mime) ||
                  (size !== null && !/^\d+$/.test(size)) ||
                  (persist && !selectedVoice(headers, voice))
                ) {
                  await response.body?.cancel()
                  throw new Error('Unexpected speech response or voice')
                }
              }
            }
          )

          signal.throwIfAborted()
          const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

          if (
            !mime ||
            !buffer.length ||
            (size !== null && Number(size) !== buffer.length) ||
            (mime === 'audio/mpeg' && !hasMpegAudio(buffer))
          ) {
            throw new Error('Invalid synthesized audio')
          }

          return { buffer, mime, expiresAt: Date.now() + CACHE_TTL_MS, saved: false }
        })
      } finally {
        queue.delete(signal)
        queue.values().next().value?.()
      }
    }

    async function load(
      sender: WebContents,
      payload: MediaTtsPayload,
      language: string,
      key: string,
      signal: AbortSignal
    ): Promise<DesktopMediaBytes> {
      const file = path.join(folder, key + '.asset')
      const cached = cache.get(key)
      cache.delete(key)
      let clip = cached && cached.expiresAt > Date.now() ? cached : undefined

      if (!clip && payload.persist) {
        const record = await disk.enqueue(accountId, key, async current => (current() ? records.read(file, key) : null))
        signal.throwIfAborted()

        if (record?.asset.mime === 'audio/mpeg') {
          clip = { ...record.asset, saved: true, expiresAt: Date.now() + CACHE_TTL_MS }
        }
      }

      clip ??= await synthesizeOnline(sender, payload, language, signal)
      signal.throwIfAborted()

      if (payload.persist && !clip.saved && clip.mime === 'audio/mpeg') {
        const sample = clip

        try {
          clip.saved = await disk.enqueue(accountId, key, current =>
            records.write(file, key, sample, () => current() && !signal.aborted)
          )
        } catch (error) {
          log(`[tts] persist_failed: ${error instanceof Error ? error.name : 'write error'}`)
        }

        signal.throwIfAborted()
      }

      cache.set(key, clip)
      trimOldest(cache, 100)

      return { bytes: clip.buffer, mime: clip.mime }
    }

    function stopWindow(this: WebContents) {
      requests.get(this)?.forEach(cancel => cancel())
    }

    lifetime.addEventListener(
      'abort',
      () => {
        for (const group of requests.values()) {
          group.forEach(cancel => cancel())
        }

        cache.clear()
      },
      { once: true }
    )

    async function synthesize(sender: WebContents, payload: MediaTtsPayload): Promise<DesktopMediaBytes> {
      checkRequest(payload)
      lifetime.throwIfAborted()
      const { requestId, text, voice, persist } = payload
      const group = requests.get(sender) ?? new Map<string, () => void>()

      if (sender.isDestroyed() || group.has(requestId)) {
        throw new Error('Invalid speech owner')
      }

      const setting = store.read().language
      const language = hasText(setting) ? setting : 'zh'
      const key = crypto.hash('sha256', JSON.stringify([language, voice, text, persist]))
      let task = pending.get(key)

      if (!task) {
        const controller = new AbortController()
        task = { controller, users: 0, promise: load(sender, payload, language, key, controller.signal) }
        pending.set(key, task)
      }

      const held = task
      held.users++

      // 共享同一段音频，取消和销毁只释放当前窗口自己的等待者。
      if (!group.size) {
        requests.set(sender, group)
        sender.once('destroyed', stopWindow)
        sender.once('render-process-gone', stopWindow)
        sender.once('did-navigate', stopWindow)
      }

      let rejectRequest!: (error: Error) => void

      const cancelled = new Promise<never>((_, reject) => {
        rejectRequest = reject
      })

      const cancel = () => {
        release()
        rejectRequest(new Error('Speech cancelled'))
      }

      function release() {
        if (group.get(requestId) !== cancel) {
          return
        }

        group.delete(requestId)

        if (!group.size) {
          sender.off('destroyed', stopWindow)
          sender.off('render-process-gone', stopWindow)
          sender.off('did-navigate', stopWindow)
          requests.delete(sender)
        }

        if (--held.users === 0) {
          pending.delete(key)

          held.controller.abort()
        }
      }

      group.set(requestId, cancel)

      try {
        const result = await Promise.race([held.promise, cancelled])
        assertCurrent()

        return result
      } finally {
        release()
      }
    }

    return {
      synthesize,
      cancel: (sender: WebContents, id: string) => requests.get(sender)?.get(id)?.()
    }
  }

  return { open, clear: (id: string) => disk.clear(id, directory(id)) }
}
