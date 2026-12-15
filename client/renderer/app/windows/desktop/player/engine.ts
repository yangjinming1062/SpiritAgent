import { RENDERER_TIMINGS } from '@/shared/constants'
import { $dayPhase, ambientPhaseFilter } from '@/shared/lib/day-phase'
import { mediaBlob } from '@/shared/lib/media-object-url'
import { createTransitionLayer } from '@/shared/lib/video-transition'
import { backgroundMedia } from '@/shared/platform/desktop'
import {
  DEFAULT_STAGE_LAYOUT,
  DESKTOP_EMPTY_PLAY_PREFIX,
  getUiEffect,
  getUiPalette,
  normalizeUiTheme
} from '@ipc/contracts'
import type {
  DesktopBackgroundPlayback,
  DesktopBackgroundState,
  DesktopBackgroundTarget,
  DesktopBackgroundUpdate
} from '@ipc/contracts'

import {
  acknowledgeSlot,
  attachSlotListeners,
  createVideoSlots,
  resetSlot,
  updateMediaLayout,
  updateVideoLayout,
  type VideoSlot,
  waitForFrame
} from './dual-buffer'
import { createReceiptLog, deliverPlayback } from './receipt'

const FALLBACK_BACKGROUND = 'radial-gradient(circle at center, var(--ui-fill-hover), var(--ui-app-bg) 72%)'
const IMAGE_DISPLAY_MS = 5_000

export interface DesktopPlayerElements {
  first: HTMLVideoElement
  second: HTMLVideoElement
  backdrop: HTMLDivElement
  poster: HTMLImageElement
  transitionFrame: HTMLCanvasElement
}

interface ImagePlayback {
  playId: string
  remainingMs: number
  running: { timer: ReturnType<typeof setTimeout>; endsAt: number } | null
}

interface PendingPoster {
  media: DesktopBackgroundTarget
  image: HTMLImageElement
  url: string
  timeout: ReturnType<typeof setTimeout>
}

/**
 * 桌面壁纸播放器：首帧就绪才切换、失败保留当前画面、临时地址随槽位释放。
 * 只消费主进程取得的账户媒体字节，没有鉴权、API 或会话能力。
 */
export function createDesktopPlayer(elements: DesktopPlayerElements): () => void {
  const bridge = backgroundMedia()

  if (!bridge) {
    throw new Error('Desktop background bridge is unavailable')
  }

  const { first, second, backdrop: fill, poster: still, transitionFrame: transitionCanvas } = elements

  const slots = createVideoSlots([first, second])

  let active: number | null = null
  let retainedLoop: number | null = null
  let pending: number | null = null
  let returningLoop: number | null = null
  let returningFrom: number | null = null
  let notifyReturnFrame = false
  let deferredMedia: DesktopBackgroundTarget | null = null
  let source: { id: string | null; video: Blob | null; poster: Blob | null } | null = null
  let accountEpoch = -1
  let revision = -1
  let paused = false
  let fallbackPoster: string | null = null
  let fillPosterUrl: string | null = null
  let disposed = false
  let emptyTarget: DesktopBackgroundTarget | null = null
  let pendingPoster: PendingPoster | null = null
  let staticMedia: DesktopBackgroundTarget | null = null
  let waitingImage: DesktopBackgroundTarget | null = null
  let imagePlayback: ImagePlayback | null = null
  let layout = DEFAULT_STAGE_LAYOUT

  const { ready } = bridge
  const receipts = createReceiptLog(bridge, () => disposed)

  const filterFor = (media: DesktopBackgroundTarget | null): string =>
    ambientPhaseFilter(media?.backgroundKind !== 'scene' || media.phaseMedia, media?.dayPhase ?? undefined)

  const transition = createTransitionLayer(transitionCanvas)

  function setFill(url: string | null): void {
    fillPosterUrl = url
    fill.style.backgroundImage = url ? `url("${url}")` : FALLBACK_BACKGROUND
  }

  function syncPhaseFilter(): void {
    for (const slot of slots) {
      slot.element.style.filter = filterFor(slot.media)
    }

    const filter = filterFor(active === null ? staticMedia : slots[active].media)
    fill.style.filter = `blur(24px) brightness(.6) ${filter === 'none' ? '' : filter}`
    still.style.filter = filter
  }

  function updatePosterLayout(): void {
    updateMediaLayout(still, still.naturalWidth, still.naturalHeight, staticMedia?.layout ?? layout)
  }

  function showPoster(url: string | null): void {
    syncPhaseFilter()

    if (url) {
      setFill(url)
    } else if (!fillPosterUrl) {
      setFill(null)
    }

    if (url && active === null) {
      still.src = url
      updatePosterLayout()
      still.style.opacity = '1'
    } else {
      still.style.opacity = '0'
    }
  }

  function acknowledgeImage(
    media: DesktopBackgroundTarget,
    status: DesktopBackgroundPlayback['status'],
    error?: string
  ): void {
    if (!media.playId || receipts.has(media.playId, media.revision)) {
      return
    }

    if (status === 'started' && media.kind === 'once' && paused) {
      waitingImage = media

      return
    }

    if (status === 'started') {
      if (media.kind === 'once') {
        if (media.expiresAt && Date.parse(media.expiresAt) <= Date.now()) {
          acknowledgeImage(media, 'failed', 'Image request expired before display')

          return
        }

        imagePlayback = { playId: media.playId, remainingMs: IMAGE_DISPLAY_MS, running: null }
        syncImagePlayback()
      }
    } else {
      if (waitingImage?.playId === media.playId) {
        waitingImage = null
      }

      if (imagePlayback?.playId === media.playId) {
        if (imagePlayback.running) {
          clearTimeout(imagePlayback.running.timer)
        }

        imagePlayback = null
      }
    }

    receipts.send(media, status, error)
  }

  function syncImagePlayback(): void {
    const playback = imagePlayback

    if (!playback) {
      return
    }

    if (paused) {
      if (playback.running) {
        clearTimeout(playback.running.timer)
        playback.remainingMs = Math.max(0, playback.running.endsAt - performance.now())
        playback.running = null
      }

      return
    }

    if (!playback.running) {
      playback.running = {
        endsAt: performance.now() + playback.remainingMs,
        timer: setTimeout(() => {
          if (imagePlayback === playback && active === null && staticMedia?.playId === playback.playId) {
            acknowledgeImage(staticMedia, 'completed')
          }
        }, playback.remainingMs)
      }
    }
  }

  function flushWaitingImage(): void {
    const media = waitingImage

    if (!media) {
      return
    }

    waitingImage = null

    if (active === null && staticMedia?.playId === media.playId) {
      acknowledgeImage(staticMedia, 'started')
    }
  }

  async function confirmImageFrame(media: DesktopBackgroundTarget): Promise<void> {
    const displayed = (): DesktopBackgroundTarget | null =>
      !disposed && active === null && sameRevision(staticMedia, media) ? staticMedia : null

    try {
      await still.decode()
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))

      const current = displayed()

      if (current) {
        acknowledgeImage(current, 'started')
      }
    } catch (error) {
      const current = displayed()

      if (current) {
        acknowledgeImage(current, 'failed', String(error))
      }
    }
  }

  function sameRevision(current: DesktopBackgroundTarget | null, next: DesktopBackgroundState): boolean {
    return current?.accountEpoch === next.accountEpoch && current.revision === next.revision
  }

  function cancelPoster(status: 'failed' | 'interrupted' | null, error?: string): void {
    const current = pendingPoster

    if (!current) {
      return
    }

    pendingPoster = null
    clearTimeout(current.timeout)
    current.image.removeAttribute('src')
    URL.revokeObjectURL(current.url)

    if (status) {
      acknowledgeImage(current.media, status, error)
    }
  }

  function preparePoster(media: DesktopBackgroundTarget, poster: Blob): void {
    const url = URL.createObjectURL(poster)
    const image = new Image()

    const next: PendingPoster = {
      media,
      image,
      url,
      timeout: setTimeout(
        () => cancelPoster('failed', 'Image first frame timed out'),
        RENDERER_TIMINGS.desktopBackgroundMediaTimeoutMs
      )
    }

    pendingPoster = next
    image.src = url

    void image
      .decode()
      .then(() => {
        if (pendingPoster !== next) {
          return
        }

        const target = next.media

        if (target.expiresAt && Date.parse(target.expiresAt) <= Date.now()) {
          cancelPoster('failed', 'Image request expired before display')

          return
        }

        if (active !== null) {
          captureSlot(slots[active])
        }

        if (staticMedia) {
          acknowledgeImage(staticMedia, 'interrupted')
        }

        for (const slot of slots) {
          acknowledgeSlot(slot, 'interrupted', undefined, receipts)
          reset(slot)
        }

        pendingPoster = null
        clearTimeout(next.timeout)
        active = retainedLoop = null
        const previousPoster = fallbackPoster
        fallbackPoster = url
        staticMedia = target
        showPoster(url)
        transition.fade()

        if (previousPoster) {
          URL.revokeObjectURL(previousPoster)
        }

        if (target.playId) {
          void confirmImageFrame(target)
        }
      })
      .catch(error => {
        if (pendingPoster === next) {
          cancelPoster('failed', String(error))
        } else if (fallbackPoster === url && sameRevision(staticMedia, next.media)) {
          acknowledgeImage(next.media, 'failed', String(error))
        }
      })
  }

  function interruptDeferred(): void {
    const media = deferredMedia

    if (!media?.playId || disposed) {
      return
    }

    receipts.send(media, 'interrupted')
  }

  function reset(slot: VideoSlot): void {
    if (pending !== null && slots[pending] === slot) {
      pending = null

      if (active !== null && slots[active].media?.kind === 'loop') {
        slots[active].element.loop = slots[active].media?.transition !== 'fade'
      }
    }

    if (slot.posterUrl && fillPosterUrl === slot.posterUrl) {
      setFill(slots.find(item => item !== slot && item.posterUrl)?.posterUrl ?? fallbackPoster)
    }

    resetSlot(slot)
  }

  function start(slot: VideoSlot): void {
    const attempt = ++slot.playAttempt

    if (paused || !slot.ready || slot.terminal) {
      slot.element.pause()

      return
    }

    if (!slot.started && slot.media?.expiresAt && Date.parse(slot.media.expiresAt) <= Date.now()) {
      failSlot(slot, 'Playback request expired before playback started')

      return
    }

    const generation = slot.generation

    void slot.element.play().catch(error => {
      if (
        !paused &&
        active !== null &&
        slots[active] === slot &&
        slot.generation === generation &&
        slot.playAttempt === attempt &&
        slot.ready &&
        !slot.terminal
      ) {
        failSlot(slot, String(error))
      }
    })
  }

  function failSlot(slot: VideoSlot, error: string): void {
    acknowledgeSlot(slot, 'failed', error, receipts)
    slot.terminal = true
    const returnFailed = returningLoop !== null && slots[returningLoop] === slot

    if (returnFailed) {
      returningLoop = returningFrom = retainedLoop = null
      notifyReturnFrame = false

      if (slot.timeout) {
        clearTimeout(slot.timeout)
        slot.timeout = null
      }
    }

    if (active !== null && slots[active] === slot) {
      transition.reset()

      if (pending !== null) {
        activate(pending)
      }
    } else {
      reset(slot)
    }

    if (returnFailed) {
      receiveDeferred()
    }
  }

  function captureSlot(slot: VideoSlot): void {
    if (paused || !slot.ready || slot.element.error || !slot.element.videoWidth) {
      return
    }

    transition.capture(slot.element, filterFor(slot.media))
  }

  function show(index: number): void {
    const slot = slots[index]
    const previous = active === null ? null : slots[active]

    // 只交接已经展示的图片，解码期间临时显示的视频封面无需叠在首帧上。
    if (!previous && staticMedia && !paused) {
      transition.capture(still, filterFor(staticMedia))
      transition.fade()
    }

    if (staticMedia && (slot.media?.kind === 'loop' || staticMedia.kind === 'once')) {
      acknowledgeImage(staticMedia, 'interrupted')
      staticMedia = null
    }

    if (!staticMedia && slot.posterUrl && fallbackPoster) {
      URL.revokeObjectURL(fallbackPoster)
      fallbackPoster = null
    }

    still.removeAttribute('src')

    if (
      previous &&
      previous !== slot &&
      (previous.media?.transition === 'fade' ||
        slot.media?.transition === 'fade' ||
        !(sharesBase(previous.media, slot.media!) || sharesBase(slot.media, previous.media!)))
    ) {
      captureSlot(previous)
      transition.fade()
    }

    active = index

    slot.element.style.opacity = '1'
    still.style.opacity = '0'
    showPoster(slot.posterUrl)

    for (let i = 0; i < slots.length; i += 1) {
      if (i !== index) {
        slots[i].element.style.opacity = '0'
        slots[i].element.pause()
      }
    }

    start(slot)
  }

  function finishReturn(index: number): void {
    const slot = slots[index]

    if (returningLoop !== index || !slot.ready || slot.terminal) {
      return
    }

    const previous = returningFrom
    returningLoop = null
    returningFrom = null

    if (slot.timeout) {
      clearTimeout(slot.timeout)
      slot.timeout = null
    }

    if (notifyReturnFrame) {
      acknowledgeSlot(slot, 'first-frame', undefined, receipts)
      notifyReturnFrame = false
    }

    show(index)

    if (previous !== null && previous !== index) {
      acknowledgeSlot(slots[previous], 'interrupted', undefined, receipts)
      reset(slots[previous])
    }

    receiveDeferred()
  }

  function receiveDeferred(): void {
    const next = deferredMedia
    deferredMedia = null

    if (next) {
      receive(next)
    }
  }

  function restoreLoop(notifyFirstFrame = false): void {
    if (retainedLoop === null || !slots[retainedLoop].ready || slots[retainedLoop].terminal) {
      return
    }

    const index = retainedLoop
    const slot = slots[index]
    returningLoop = index
    returningFrom = active
    notifyReturnFrame = notifyFirstFrame
    slot.element.pause()
    slot.element.loop = slot.media?.transition !== 'fade'

    if (slot.element.currentTime === 0 && !slot.element.seeking) {
      finishReturn(index)
    } else {
      // 寻帧前登记首帧回调；seeked 触发时该帧可能已呈现，暂停状态不会再产生下一帧。
      slot.timeout = setTimeout(
        () => failSlot(slot, 'Playback could not return to the first frame'),
        RENDERER_TIMINGS.desktopBackgroundMediaTimeoutMs
      )
      waitForFrame(
        slot,
        () => disposed,
        () => finishReturn(index)
      )
      slot.element.currentTime = 0
    }
  }

  function sharesBase(loop: DesktopBackgroundTarget | null, candidate: DesktopBackgroundTarget): boolean {
    return (
      loop?.kind === 'loop' &&
      loop.presentationEpoch === candidate.presentationEpoch &&
      loop.transition === 'natural' &&
      candidate.transition === 'natural' &&
      loop.continuity === 'base' &&
      candidate.continuity === 'base' &&
      loop.inputImageHash !== null &&
      loop.inputImageHash === candidate.inputImageHash
    )
  }

  function activate(index: number): void {
    const slot = slots[index]

    if (!slot.media || !slot.ready || slot.terminal) {
      return
    }

    if (slot.media.expiresAt && Date.parse(slot.media.expiresAt) <= Date.now()) {
      acknowledgeSlot(slot, 'failed', 'Playback request expired before playback started', receipts)
      reset(slot)

      if (active !== null) {
        slots[active].element.loop = slots[active].media?.kind === 'loop' && slots[active].media?.transition !== 'fade'
        start(slots[active])
      }

      return
    }

    if (slot.timeout) {
      clearTimeout(slot.timeout)
      slot.timeout = null
    }

    pending = null
    const previous = active

    if (
      slot.media.kind === 'once' &&
      previous !== null &&
      !slots[previous].terminal &&
      slots[previous].media?.kind === 'loop' &&
      slots[previous].media?.presentationEpoch === slot.media.presentationEpoch
    ) {
      retainedLoop = previous
    } else {
      retainedLoop = null
    }

    show(index)

    if (previous !== null && previous !== index && previous !== retainedLoop) {
      acknowledgeSlot(slots[previous], 'interrupted', undefined, receipts)
      reset(slots[previous])
    }
  }

  function onLoaded(index: number): void {
    const slot = slots[index]

    if (!slot.media || slot.ready || slot.terminal) {
      return
    }

    if (slot.media.expiresAt && Date.parse(slot.media.expiresAt) <= Date.now()) {
      acknowledgeSlot(slot, 'failed', 'Playback request expired before the first frame was ready', receipts)
      reset(slot)

      return
    }

    if (slot.timeout) {
      clearTimeout(slot.timeout)
      slot.timeout = null
    }

    slot.ready = true
    updateVideoLayout(slot, layout)
    acknowledgeSlot(slot, 'first-frame', undefined, receipts)

    const previous = active === null ? null : slots[active].media
    const rotate = previous?.playId?.startsWith('render:complete:') && slot.media.playId?.startsWith('render:complete:')

    const pairedWake =
      previous?.playId?.startsWith('render:complete:') &&
      slot.media.playId?.startsWith('render:wake:') &&
      previous.presentationEpoch === slot.media.presentationEpoch

    if (
      active !== null &&
      previous?.kind === 'loop' &&
      !slots[active].terminal &&
      !slots[active].element.error &&
      !slots[active].element.ended &&
      ((slot.media.kind === 'once' && sharesBase(previous, slot.media)) || rotate || pairedWake)
    ) {
      pending = index
      // 保底循环继续到自然结束，已解码的短动作从共同基础画面开始。
      slots[active].element.loop = false

      if (slot.media.expiresAt) {
        slot.timeout = setTimeout(
          () => {
            if (pending === index) {
              acknowledgeSlot(slot, 'failed', 'Playback request expired while waiting for the loop boundary', receipts)
              reset(slot)
            }
          },
          Math.max(0, Date.parse(slot.media.expiresAt) - Date.now())
        )
      }

      return
    }

    activate(index)
  }

  const listeners = slots.map((slot, index) =>
    attachSlotListeners(slot, {
      isDisposed: () => disposed,
      loaded: () => onLoaded(index),
      playing: () => {
        if (active === index && !slot.started && !slot.terminal) {
          slot.started = true
          acknowledgeSlot(slot, 'started', undefined, receipts)
        }
      },
      resize: () => updateVideoLayout(slot, layout),
      ended: () => {
        if (active !== index || !slot.element.ended) {
          return
        }

        if (slot.media?.kind === 'loop' && pending !== null) {
          activate(pending)
        } else if (slot.media?.kind === 'loop' && slot.media.transition === 'fade') {
          captureSlot(slot)
          waitForFrame(slot, () => disposed, transition.fade)
          slot.element.currentTime = 0
          start(slot)
        } else if (slot.media?.kind === 'once') {
          // 终态交给宿主重读最新基础舞台，不能直接恢复演出开始时保留的旧循环。
          acknowledgeSlot(slot, 'completed', undefined, receipts)
        }
      },
      failed: () => {
        if (slot.media && !slot.terminal && slot.element.error) {
          failSlot(slot, slot.element.error.message || 'Video could not be decoded')
        }
      }
    })
  )

  function clear(): void {
    source = null
    cancelPoster('interrupted')
    emptyTarget = null

    if (staticMedia) {
      acknowledgeImage(staticMedia, 'interrupted')
      staticMedia = null
    }

    layout = DEFAULT_STAGE_LAYOUT
    returningLoop = null
    returningFrom = null
    notifyReturnFrame = false
    transition.reset()
    interruptDeferred()
    deferredMedia = null

    for (const slot of slots) {
      acknowledgeSlot(slot, 'interrupted', undefined, receipts)
      reset(slot)
    }

    active = null
    retainedLoop = null
    pending = null
    receipts.clear()

    if (fallbackPoster) {
      URL.revokeObjectURL(fallbackPoster)
      fallbackPoster = null
    }

    setFill(null)
    still.removeAttribute('src')
    showPoster(null)
  }

  function applyState(state: DesktopBackgroundState): void {
    const theme = normalizeUiTheme(state.theme)
    const playbackChanged = state.paused !== paused
    paused = state.paused

    if (paused && playbackChanged) {
      transition.reset()
    }

    layout = state.layout
    document.documentElement.dataset.theme = theme
    document.documentElement.dataset.palette = getUiPalette(theme)
    document.documentElement.dataset.effect = getUiEffect(theme)
    syncImagePlayback()

    if (playbackChanged && active !== null) {
      start(slots[active])
    }
  }

  function updateState(state: DesktopBackgroundState): void {
    if (state.accountEpoch !== accountEpoch || state.revision !== revision) {
      return
    }

    for (const slot of slots) {
      if (slot.media && sameRevision(slot.media, state)) {
        slot.media = { ...slot.media, ...state }
        updateVideoLayout(slot, state.layout)
      }
    }

    if (pendingPoster && sameRevision(pendingPoster.media, state)) {
      pendingPoster.media = { ...pendingPoster.media, ...state }
    }

    if (staticMedia && sameRevision(staticMedia, state)) {
      staticMedia = { ...staticMedia, ...state }
      updatePosterLayout()
    }

    if (deferredMedia && sameRevision(deferredMedia, state)) {
      deferredMedia = { ...deferredMedia, ...state }
    }

    applyState(state)
    syncPhaseFilter()
    flushWaitingImage()
  }

  function receive(update: DesktopBackgroundUpdate): void {
    if (disposed) {
      return
    }

    if (!('playId' in update)) {
      updateState(update)

      return
    }

    if (update.accountEpoch < accountEpoch || (update.accountEpoch === accountEpoch && update.revision < revision)) {
      return
    }

    const sameEmpty = update.clear && emptyTarget?.playId === update.playId && sameRevision(emptyTarget, update)

    if (update.accountEpoch !== accountEpoch || (update.clear && !sameEmpty)) {
      clear()
      accountEpoch = update.accountEpoch
      revision = -1
    }

    let media: DesktopBackgroundTarget

    if ('video' in update) {
      const { video, poster, ...target } = update
      media = target

      if (!media.clear && source?.id !== media.sourceId) {
        source = { id: media.sourceId, video: video && mediaBlob(video), poster: poster && mediaBlob(poster) }
      }
    } else {
      media = update
    }

    if (!media.clear && source?.id !== media.sourceId) {
      // 新窗口可能先收到换播指令。就绪握手会补发完整素材。
      void deliverPlayback(ready, () => !disposed && accountEpoch === media.accountEpoch && revision < media.revision)

      return
    }

    revision = media.revision
    applyState(media)

    if (media.clear) {
      if (!sameEmpty && media.playId) {
        if (!media.playId.startsWith(DESKTOP_EMPTY_PLAY_PREFIX)) {
          acknowledgeImage(media, 'failed', 'Stage media is unavailable')

          return
        }

        emptyTarget = media
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (!disposed && emptyTarget === media) {
              receipts.send(media, 'completed')
            }
          })
        )
      }

      return
    }

    emptyTarget = null
    const video = source?.video
    const poster = source?.poster
    const existing = slots.findIndex(slot => sameRevision(slot.media, media))

    if (existing !== -1) {
      slots[existing].media = media
      updateVideoLayout(slots[existing], layout)
    }

    syncPhaseFilter()

    if (pendingPoster) {
      if (sameRevision(pendingPoster.media, media)) {
        pendingPoster.media = media

        return
      }

      cancelPoster(pendingPoster.media.playId === media.playId ? null : 'interrupted')
    }

    if (existing !== -1 || (media.playId && receipts.has(media.playId, media.revision))) {
      if (existing !== -1 && active === null) {
        showPoster(slots[existing].posterUrl)
      }

      if (active !== null) {
        start(slots[active])
      }

      return
    }

    if (returningLoop !== null) {
      if (deferredMedia?.playId && deferredMedia.playId !== media.playId) {
        interruptDeferred()
      }

      deferredMedia = media

      return
    }

    const reusableLoop = slots.findIndex(
      slot =>
        slot.media?.kind === 'loop' &&
        media.kind === 'loop' &&
        slot.ready &&
        !slot.terminal &&
        slot.media.sourceId === media.sourceId &&
        slot.media.visualId === media.visualId &&
        slot.media.presentationEpoch === media.presentationEpoch &&
        slot.media.visualVersion === media.visualVersion &&
        slot.media.continuity === media.continuity &&
        slot.media.transition === media.transition &&
        slot.media.inputImageHash === media.inputImageHash
    )

    if (video && reusableLoop !== -1) {
      if (pending !== null && pending !== reusableLoop) {
        acknowledgeSlot(slots[pending], 'interrupted', undefined, receipts)
        reset(slots[pending])
      }

      const slot = slots[reusableLoop]
      acknowledgeSlot(slot, 'interrupted', undefined, receipts)
      slot.media = media
      slot.started = false
      slot.terminal = false

      if (pending === reusableLoop) {
        // 仍在等待当前循环自然结束，按新请求重新安排过期时间和首帧回执。
        slot.ready = false
        onLoaded(reusableLoop)

        return
      }

      if (active === reusableLoop && media.playId === null) {
        retainedLoop = null
        start(slot)

        return
      }

      retainedLoop = reusableLoop
      restoreLoop(true)

      return
    }

    if (!video) {
      if (!poster) {
        acknowledgeImage(media, 'failed', 'Stage media is unavailable')
      } else if (sameRevision(staticMedia, media)) {
        staticMedia = media
        updatePosterLayout()
        syncPhaseFilter()
        flushWaitingImage()
      } else {
        preparePoster(media, poster)
      }

      return
    }

    // 新套装或持续画面替换不能返回已失效的保留循环。
    if (retainedLoop !== null && media.kind === 'loop') {
      const retained = slots[retainedLoop]

      if (
        retained.media?.visualId !== media.visualId ||
        retained.media?.presentationEpoch !== media.presentationEpoch ||
        retained.media?.visualVersion !== media.visualVersion
      ) {
        acknowledgeSlot(retained, 'interrupted', undefined, receipts)
        reset(retained)
        retainedLoop = null
      }
    }

    // 新动作到达时先回到保留的持续状态，另一缓冲才可安全解码。
    if (active !== null && slots[active].media?.kind === 'once' && retainedLoop !== null) {
      acknowledgeSlot(slots[active], 'interrupted', undefined, receipts)
      restoreLoop()

      if (returningLoop !== null) {
        deferredMedia = media

        return
      }
    }

    const next = active === 0 ? 1 : 0
    const slot = slots[next]

    if (slot.media) {
      acknowledgeSlot(slot, 'interrupted', undefined, receipts)
    }

    reset(slot)
    slot.media = media
    slot.videoUrl = URL.createObjectURL(video)
    slot.posterUrl = poster ? URL.createObjectURL(poster) : null
    slot.element.loop = media.kind === 'loop' && media.transition !== 'fade'
    slot.element.style.objectFit = 'contain'
    slot.element.src = slot.videoUrl

    if (slot.posterUrl) {
      slot.element.poster = slot.posterUrl

      if (active === null && !staticMedia) {
        showPoster(slot.posterUrl)
      }
    }

    slot.timeout = setTimeout(() => {
      slot.timeout = null

      if (!slot.ready) {
        acknowledgeSlot(slot, 'failed', 'Video first frame timed out', receipts)
        reset(slot)
      }
    }, RENDERER_TIMINGS.desktopBackgroundMediaTimeoutMs)
    slot.element.load()
    waitForFrame(
      slot,
      () => disposed,
      () => onLoaded(next)
    )

    if (active !== null && paused) {
      slots[active].element.pause()
    }
  }

  const updateAllMediaLayouts = (): void => {
    transition.reset()
    slots.forEach(slot => updateVideoLayout(slot, layout))
    updatePosterLayout()
  }

  const off = bridge.onMedia(receive)
  const offPhase = $dayPhase.listen(syncPhaseFilter)

  window.addEventListener('resize', updateAllMediaLayouts)
  still.addEventListener('load', updatePosterLayout)

  void deliverPlayback(ready, () => !disposed)

  return () => {
    off()
    offPhase()
    clear()
    disposed = true
    listeners.forEach(remove => remove())
    window.removeEventListener('resize', updateAllMediaLayouts)
    still.removeEventListener('load', updatePosterLayout)
  }
}
