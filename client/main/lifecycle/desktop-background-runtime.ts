import { hash, randomUUID } from 'node:crypto'

import type { WebContents } from 'electron'

import type {
  DesktopBackgroundPlayback,
  DesktopBackgroundRequest,
  DesktopBackgroundUpdate,
  DesktopMediaBytes,
  DesktopMediaReference
} from '@ipc/contracts'
import { DESKTOP_EMPTY_PLAY_PREFIX } from '@ipc/contracts'
import { errorMessage } from '@runtime'

import { assetKey } from '../../shared/asset-url'
import { CLIENT_LIMITS } from '../../shared/constants'

import { emptyDesktopBackground, parseDesktopBackgroundRequest } from './desktop-background'

interface DesktopBackgroundOptions {
  authIdentity: () => string | null
  assertDesktop: (sender: WebContents) => void
  captureEligibility: (sender: WebContents) => () => boolean
  isPaused: () => boolean
  seedTheme: () => string | undefined
  loadMedia: (sender: WebContents, reference: DesktopMediaReference) => Promise<DesktopMediaBytes>
  send: (background: DesktopBackgroundUpdate) => void
  playback: (playback: DesktopBackgroundPlayback) => void
  log: (message: string) => void
}

interface MediaRead {
  id: string
  reload: boolean
  asset?: DesktopMediaBytes
  error?: Error
}

interface BackgroundLoad {
  video?: MediaRead
  poster?: MediaRead
  resume?: () => void
}

export function createDesktopBackgroundRuntime(options: DesktopBackgroundOptions) {
  let accountEpoch = 0
  let backgroundRevision = 0
  let requestedPause = false
  const loading = new Map<string, MediaRead>()
  let preparing: BackgroundLoad | undefined
  let loadedBackground: DesktopBackgroundRequest | null = null
  let currentBackground = emptyDesktopBackground(accountEpoch, backgroundRevision)

  const dispatchedPlays = new Map<string, { revision: number; status?: DesktopBackgroundPlayback['status'] }>()

  // 只有最新一次选择等待素材。旧请求不随下载延迟保留整个调用栈。
  function stopPreparing() {
    preparing?.resume?.()
    preparing = undefined
  }

  async function load(
    sender: WebContents,
    type: 'video' | 'poster',
    reference: DesktopMediaReference,
    read: MediaRead
  ) {
    try {
      const asset = await options.loadMedia(sender, reference)
      const supported = type === 'video' ? /^video\/(?:mp4|quicktime)(?:;|$)/i : /^image\/(?:png|jpeg|webp|gif)(?:;|$)/i

      if (!(asset?.bytes instanceof Uint8Array) || !asset.bytes.byteLength || !supported.test(asset.mime)) {
        throw new Error(type === 'video' ? '桌面视频格式不可用。' : '桌面封面格式不可用。')
      }

      read.asset = asset
    } catch (error) {
      read.error = error instanceof Error ? error : new Error(String(error))
    } finally {
      if (loading.get(read.id) === read) {
        loading.delete(read.id)
        preparing?.resume?.()
      }
    }
  }

  function readSource(
    sender: WebContents,
    type: 'video' | 'poster',
    reference: DesktopMediaReference | null
  ): MediaRead | undefined {
    if (!reference) {
      return
    }

    const key = assetKey(reference.url)
    const id = `${sender.id}:${type}:${key}`
    const previous = preparing?.[type]
    const existing = loading.get(id) ?? (previous?.id === id ? previous : undefined)
    const reload = reference.reload === true

    // 封面与视频可能先后到达。主题变化仍沿用同一次刷新的结果。
    if (existing && (!reload || existing.reload)) {
      return existing
    }

    const shown = loadedBackground?.[type]

    if (!reload && shown && currentBackground[type] && assetKey(shown.url) === key) {
      return { id, asset: currentBackground[type], reload: false }
    }

    const read: MediaRead = { id, reload }
    loading.set(id, read)
    void load(sender, type, reference, read)

    return read
  }

  function sendPresentationState(next: typeof currentBackground) {
    const { accountEpoch, revision, paused, theme, layout, backgroundKind, phaseMedia, dayPhase } = next
    options.send({ accountEpoch, revision, paused, theme, layout, backgroundKind, phaseMedia, dayPhase })
  }

  function pause(paused: boolean) {
    if (currentBackground.paused === paused) {
      return
    }

    const next = { ...currentBackground, paused }

    try {
      sendPresentationState(next)
      currentBackground = next
    } catch (error) {
      options.log(`[desktop] background pause: ${errorMessage(error)}`)
    }
  }

  function interrupt(playId: string, revision: number) {
    dispatchedPlays.delete(playId)

    try {
      options.playback({ accountEpoch, revision, playId, status: 'interrupted' })
    } catch (error) {
      options.log(`[desktop] background interruption: ${errorMessage(error)}`)
    }
  }

  function track(playId: string | null, revision: number) {
    if (!playId) {
      return
    }

    dispatchedPlays.delete(playId)
    dispatchedPlays.set(playId, { revision })

    // 与双缓冲播放器保留的回执窗口一致，无法再追踪的请求明确结算为中断。
    if (dispatchedPlays.size > CLIENT_LIMITS.desktopPlaybackHistory) {
      const oldest = dispatchedPlays.entries().next()

      if (!oldest.done) {
        interrupt(oldest.value[0], oldest.value[1].revision)
      }
    }
  }

  function interruptBackground() {
    stopPreparing()

    for (const [playId, play] of dispatchedPlays) {
      interrupt(playId, play.revision)
    }
  }

  async function setBackground(sender: WebContents, raw: unknown): Promise<void> {
    options.assertDesktop(sender)
    const request = parseDesktopBackgroundRequest(raw)
    const identity = options.authIdentity()
    const eligible = options.captureEligibility(sender)

    if (request.authSessionId !== identity || !eligible()) {
      // 换号与代次更替属预期竞态，记日志后仍须失败返回，避免把未应用的背景伪装成成功。
      options.log(`[desktop] dropped stale background request (playId=${String(request.playId)})`)
      throw new Error('桌面背景请求已失效。')
    }

    const expiresAt =
      request.expiresAt && request.playId !== currentBackground.playId ? Date.parse(request.expiresAt) : Infinity

    function checkExpiry() {
      if (expiresAt <= Date.now()) {
        throw new Error('桌面播放请求已过期。')
      }
    }

    checkExpiry()

    if (request.clear) {
      stopPreparing()

      if (
        request.playId?.startsWith(DESKTOP_EMPTY_PLAY_PREFIX) &&
        currentBackground.clear &&
        request.playId === currentBackground.playId &&
        request.presentationEpoch === currentBackground.presentationEpoch
      ) {
        const next = { ...currentBackground, theme: request.theme }
        sendPresentationState(next)
        currentBackground = next
        requestedPause = request.paused

        return
      }

      const next = {
        ...emptyDesktopBackground(accountEpoch, ++backgroundRevision, request.theme),
        playId: request.playId,
        presentationEpoch: request.presentationEpoch
      }

      options.send(next)
      interruptBackground()
      requestedPause = request.paused
      loadedBackground = null
      currentBackground = next
      track(request.playId, next.revision)

      return
    }

    const pair: BackgroundLoad = { video: preparing?.video, poster: preparing?.poster }
    preparing?.resume?.()
    preparing = pair
    const valid = () => preparing === pair && eligible()

    function wait() {
      return new Promise<void>(resolve => {
        const timer = Number.isFinite(expiresAt)
          ? setTimeout(resolve, Math.min(0x7fff_ffff, expiresAt - Date.now()))
          : undefined

        timer?.unref()

        pair.resume = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }

    function check() {
      if (!valid()) {
        throw new Error('桌面背景请求已失效。')
      }

      checkExpiry()
    }

    try {
      // 当前和下一组视频、封面可以并行读取。
      while (loading.size > 2) {
        await wait()
        check()
      }

      pair.video = readSource(sender, 'video', request.video)
      pair.poster = readSource(sender, 'poster', request.poster)

      while ((pair.video && !pair.video.asset) || (pair.poster && !pair.poster.asset)) {
        const error = pair.video?.error ?? pair.poster?.error

        if (error) {
          throw error
        }

        await wait()
        check()
      }
    } catch (error) {
      if (valid() && request.playId) {
        options.playback({
          accountEpoch,
          revision: ++backgroundRevision,
          playId: request.playId,
          status: 'failed',
          error: errorMessage(error).slice(0, 2000)
        })
      }

      throw error
    } finally {
      if (preparing === pair) {
        preparing = undefined
      }
    }

    const video = pair.video?.asset ?? null
    const poster = pair.poster?.asset ?? null
    const reloaded = pair.video?.reload || pair.poster?.reload
    const sameSource = !reloaded && video === currentBackground.video && poster === currentBackground.poster

    const unchanged =
      sameSource &&
      loadedBackground &&
      request.playId === loadedBackground.playId &&
      request.presentationEpoch === loadedBackground.presentationEpoch &&
      request.visualId === loadedBackground.visualId &&
      request.visualVersion === loadedBackground.visualVersion &&
      request.expiresAt === loadedBackground.expiresAt &&
      request.kind === loadedBackground.kind &&
      request.continuity === loadedBackground.continuity &&
      request.transition === loadedBackground.transition &&
      request.inputImageHash === loadedBackground.inputImageHash

    const sourceId = sameSource
      ? currentBackground.sourceId
      : reloaded
        ? randomUUID()
        : hash(
            'sha256',
            JSON.stringify([
              request.video && assetKey(request.video.url),
              request.poster && assetKey(request.poster.url)
            ])
          )

    const { authSessionId: _authSessionId, video: _video, poster: _poster, ...settings } = request

    const target = {
      ...settings,
      accountEpoch,
      sourceId,
      paused: options.isPaused() || request.paused,
      revision: unchanged ? currentBackground.revision : ++backgroundRevision
    }

    if (
      unchanged &&
      target.theme === currentBackground.theme &&
      target.paused === currentBackground.paused &&
      target.backgroundKind === currentBackground.backgroundKind &&
      target.phaseMedia === currentBackground.phaseMedia &&
      target.dayPhase === currentBackground.dayPhase &&
      target.layout.fit === currentBackground.layout.fit &&
      target.layout.safeArea.every((value, i) => value === currentBackground.layout.safeArea[i])
    ) {
      requestedPause = request.paused

      return
    }

    const next = { ...target, video, poster }

    // 发送失败时保留已显示版本。相同目标重试必须能补发素材。
    if (unchanged) {
      sendPresentationState(next)
    } else {
      options.send(sameSource ? target : next)

      if (currentBackground.clear && currentBackground.playId) {
        dispatchedPlays.delete(currentBackground.playId)
      }

      track(request.playId, next.revision)
    }

    currentBackground = next
    loadedBackground = request
    requestedPause = request.paused
  }

  function acknowledge(raw: unknown): void {
    const value = raw as Partial<DesktopBackgroundPlayback> | null
    const dispatched = typeof value?.playId === 'string' ? dispatchedPlays.get(value.playId) : null

    if (
      !dispatched ||
      typeof value?.playId !== 'string' ||
      value.accountEpoch !== accountEpoch ||
      value.revision !== dispatched.revision ||
      typeof value.status !== 'string' ||
      !['first-frame', 'started', 'completed', 'interrupted', 'failed'].includes(value.status) ||
      dispatched.status === value.status ||
      (dispatched.status === 'started' && value.status === 'first-frame') ||
      (value.error !== undefined && (typeof value.error !== 'string' || value.error.length > 2000))
    ) {
      return
    }

    const { playId, revision, status, error } = value
    options.playback({ accountEpoch, playId, revision, status, ...(error === undefined ? {} : { error }) })
    dispatched.status = status

    if (status === 'completed' || status === 'interrupted' || status === 'failed') {
      dispatchedPlays.delete(playId)
    }
  }

  function reset(): void {
    stopPreparing()
    requestedPause = false
    loading.clear()
    loadedBackground = null
    dispatchedPlays.clear()
    currentBackground = emptyDesktopBackground(accountEpoch, ++backgroundRevision, options.seedTheme())
  }

  return {
    getState: () => currentBackground,
    set: setBackground,
    send: () => options.send(currentBackground),
    publish: () => pause(options.isPaused() || requestedPause),
    interrupt: () => {
      interruptBackground()
      pause(true)
    },
    acknowledge,
    reset,
    accountChanged: () => {
      accountEpoch += 1
      reset()
      options.send(currentBackground)
    }
  }
}
