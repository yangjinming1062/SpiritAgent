import { trimOldest } from '@runtime'

import { RENDERER_TIMINGS } from '../constants'

import type { MediaLease } from './media-cache'
import { createTransitionLayer } from './video-transition'

export interface StageVideoSource<T> {
  key: string
  mediaKey?: string
  loop: boolean
  natural?: boolean
  holdLastFrame?: boolean
  expiresAt?: number | null
  canActivate?: () => boolean
  value: T
  load: () => Promise<MediaLease>
}

interface LayerEvents<T> {
  transitionFrame: HTMLCanvasElement
  visibleImage?: () => HTMLImageElement | null
  transparent?: boolean
  presented: (source: StageVideoSource<T> | null, element: HTMLVideoElement | null) => void
  started: (source: StageVideoSource<T>) => void
  ended: (source: StageVideoSource<T>) => void
  failed: (source: StageVideoSource<T>, error: string) => void
  interrupted?: (source: StageVideoSource<T>) => void
  frame?: (element: HTMLVideoElement) => void
}

interface Slot<T> {
  element: HTMLVideoElement
  source: StageVideoSource<T> | null
  lease: MediaLease | null
  ready: boolean
  started: boolean
  terminal: boolean
  generation: number
  playAttempt: number
  timeout: ReturnType<typeof setTimeout> | null
  frame: number | null
  mediaTime: number
}

/** 透明主体与环境共用的双缓冲层；新首帧就绪前保留旧画面，短动作仅回到仍有效的循环。 */
export function createStageVideoLayer<T>(elements: HTMLVideoElement[], events: LayerEvents<T>) {
  const transition = createTransitionLayer(events.transitionFrame)

  const slots: Slot<T>[] = elements.map(element => ({
    element,
    source: null,
    lease: null,
    ready: false,
    started: false,
    terminal: false,
    generation: 0,
    playAttempt: 0,
    timeout: null,
    frame: null,
    mediaTime: 0
  }))

  let active: Slot<T> | null = null
  let selected: string | null = null
  let fallbackKey: string | null = null
  let paused = true
  let disposed = false
  const settled = new Set<string>()
  const failedMedia = new Set<string>()

  function settle(key: string): void {
    settled.add(key)
    trimOldest(settled, 64)
  }

  function cancelFrame(slot: Slot<T>): void {
    if (slot.frame !== null) {
      slot.element.cancelVideoFrameCallback(slot.frame)
    }

    slot.frame = null
  }

  function reset(slot: Slot<T>): void {
    slot.generation += 1
    cancelFrame(slot)

    if (slot.timeout) {
      clearTimeout(slot.timeout)
    }

    slot.timeout = null
    slot.element.pause()
    slot.element.style.opacity = '0'
    slot.element.removeAttribute('src')
    slot.element.load()
    slot.lease?.release()
    slot.lease = null
    slot.source = null
    slot.ready = false
    slot.started = false
    slot.terminal = false
    slot.mediaTime = 0
  }

  function watchFrame(slot: Slot<T>): void {
    cancelFrame(slot)

    if (paused || active !== slot || slot.terminal) {
      return
    }

    const generation = slot.generation

    const id = slot.element.requestVideoFrameCallback((_now, metadata) => {
      if (disposed || paused || slot.generation !== generation || active !== slot || slot.frame !== id) {
        return
      }

      slot.frame = null

      const boundary = metadata.mediaTime < slot.mediaTime
      const waiting = slots.find(other => other.ready && other.source?.key === selected && other !== slot)

      if (boundary && waiting && slot.source?.natural && waiting.source?.natural) {
        // 循环回卷时 Chromium 可能已经报告新时间，却尚未恢复可绘制的帧。保留上轮时间，等下一帧再交接。
        if (slot.element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          watchFrame(slot)

          return
        }

        show(waiting)

        if (active !== slot) {
          return
        }
      }

      slot.mediaTime = metadata.mediaTime
      events.frame?.(slot.element)
      watchFrame(slot)
    })

    slot.frame = id
  }

  function start(slot: Slot<T>): void {
    if (paused || !slot.ready || slot.terminal || active !== slot) {
      slot.element.pause()
      cancelFrame(slot)

      return
    }

    const source = slot.source

    if (!source || (!slot.started && !canActivate(source))) {
      fail(slot, 'Playback request expired before display', 'expired')

      return
    }

    const attempt = ++slot.playAttempt

    const current = () =>
      !disposed &&
      !paused &&
      active === slot &&
      slot.source === source &&
      slot.playAttempt === attempt &&
      !slot.terminal

    void slot.element
      .play()
      .then(() => {
        if (!current()) {
          return
        }

        if (!slot.started) {
          if (!canActivate(source)) {
            fail(slot, 'Playback request expired before display', 'expired')

            return
          }

          if (slot.timeout) {
            clearTimeout(slot.timeout)
            slot.timeout = null
          }

          slot.started = true
          events.started(source)
        }

        watchFrame(slot)
      })
      .catch(error => {
        if (current()) {
          fail(slot, String(error))
        }
      })
  }

  function canActivate(source: StageVideoSource<T>): boolean {
    return (source.expiresAt == null || Date.now() < source.expiresAt) && (source.canActivate?.() ?? true)
  }

  function show(slot: Slot<T>): void {
    if (slot.source && !slot.started && !canActivate(slot.source)) {
      fail(slot, 'Playback request expired before display', 'expired')

      return
    }

    const previous = active

    if (previous !== slot) {
      // 同一媒体复用原槽，单次动作和衔接它的视频保留起止姿态。
      const image = !previous && events.visibleImage?.()

      if (!paused && image && !image.hidden) {
        transition.capture(image)
        transition.fade()
      } else if (!paused && previous?.started && !previous.terminal && previous.source?.loop && slot.source?.loop) {
        transition.capture(previous.element)
        transition.fade(events.transparent ? slot.element : undefined)
      } else {
        transition.reset()
      }
    }

    active = slot
    slot.element.style.opacity = '1'

    for (const other of slots) {
      if (other === slot) {
        continue
      }

      other.element.style.opacity = '0'
      other.element.pause()
      cancelFrame(other)
    }

    events.presented(slot.source, slot.element)

    if (previous && previous !== slot && (previous.source?.mediaKey ?? previous.source?.key) !== fallbackKey) {
      if (!previous.terminal && previous.source) {
        events.interrupted?.(previous.source)
      }

      reset(previous)
    }

    start(slot)
  }

  function restore(slot: Slot<T>): void {
    const fallback = slots.find(
      other =>
        other !== slot &&
        other.ready &&
        other.source &&
        (other.source.mediaKey ?? other.source.key) === fallbackKey &&
        other.source.loop
    )

    if (active === slot) {
      active = null
      transition.reset()

      if (fallback) {
        show(fallback)
      } else {
        events.presented(null, null)
      }
    }

    reset(slot)
  }

  function fail(slot: Slot<T>, error: string, reason: 'media' | 'expired' = 'media'): void {
    if (!slot.source || slot.terminal) {
      return
    }

    const source = slot.source
    settle(source.key)

    if (reason === 'media') {
      failedMedia.add(source.mediaKey ?? source.key)
      trimOldest(failedMedia, 64)
    }

    slot.terminal = true
    restore(slot)

    if (reason === 'expired') {
      events.interrupted?.(source)
    } else {
      events.failed(source, error)
    }
  }

  function setDeadline(slot: Slot<T>, source: StageVideoSource<T>): void {
    if (slot.timeout) {
      clearTimeout(slot.timeout)
    }

    const expiresIn = source.expiresAt == null ? Infinity : source.expiresAt - Date.now()

    if (expiresIn <= 0) {
      fail(slot, 'Playback request expired before display', 'expired')

      return
    }

    const timeout = slot.ready ? Infinity : RENDERER_TIMINGS.stageMediaTimeoutMs

    if (expiresIn < Infinity && expiresIn <= timeout) {
      slot.timeout = setTimeout(() => fail(slot, 'Playback request expired before display', 'expired'), expiresIn)
    } else {
      slot.timeout = slot.ready ? null : setTimeout(() => fail(slot, 'Video first frame timed out'), timeout)
    }
  }

  function presentReady(slot: Slot<T>): void {
    const waitForLoop =
      active !== slot &&
      active?.source?.loop &&
      active.source.natural &&
      slot.source?.natural &&
      active.started &&
      !active.terminal &&
      !paused &&
      !active.element.paused &&
      !active.element.ended

    if (slot.source?.key === selected && !waitForLoop) {
      show(slot)
    }
  }

  const removers = slots.map(slot => {
    const ended = (): void => {
      if (active !== slot || !slot.source || slot.source.loop || slot.terminal || !slot.element.ended) {
        return
      }

      const source = slot.source
      settle(source.key)
      slot.terminal = true

      if (!source.holdLastFrame) {
        restore(slot)
      }

      events.ended(source)
    }

    const failed = (): void => {
      if (slot.element.error) {
        fail(slot, slot.element.error.message || 'Video could not be decoded')
      }
    }

    slot.element.addEventListener('error', failed)
    slot.element.addEventListener('ended', ended)

    return () => {
      slot.element.removeEventListener('error', failed)
      slot.element.removeEventListener('ended', ended)
    }
  })

  function setPaused(value: boolean): void {
    if (paused === value) {
      return
    }

    paused = value

    if (paused) {
      transition.reset()
    }

    if (active) {
      start(active)
    }
  }

  function clear(toImage: boolean): void {
    if (toImage && active?.started && !active.element.error) {
      transition.capture(active.element)
      transition.fade()
    } else {
      transition.reset()
    }

    selected = fallbackKey = active = null

    for (const slot of slots) {
      if (slot.source && !slot.terminal) {
        events.interrupted?.(slot.source)
      }
    }

    slots.forEach(reset)
    events.presented(null, null)
  }

  return {
    setPaused,
    showImage(): void {
      if (!disposed) {
        clear(true)
      }
    },
    cancelPending(): void {
      selected = active?.source?.key ?? null
      fallbackKey = null

      for (const slot of slots) {
        if (slot === active) {
          continue
        }

        if (slot.source && !slot.terminal) {
          events.interrupted?.(slot.source)
        }

        reset(slot)
      }
    },
    set(source: StageVideoSource<T> | null, baseKey: string | null = null): void {
      if (disposed) {
        return
      }

      if (!source) {
        clear(false)

        return
      }

      selected = source.key
      fallbackKey = baseKey

      // 已终态的任务不重装；无独立任务身份的基础媒体按版本抑制解码失败后的自动重试。
      const mediaKey = source.mediaKey ?? source.key

      if (settled.has(source.key) || (mediaKey === source.key && failedMedia.has(mediaKey))) {
        return
      }

      const existing = slots.find(
        slot =>
          slot.source?.key === source.key ||
          (source.mediaKey &&
            slot.source?.mediaKey === source.mediaKey &&
            slot.source.loop &&
            source.loop &&
            slot.ready)
      )

      if (existing) {
        if (existing.source?.key !== source.key) {
          if (!existing.terminal && existing.source) {
            events.interrupted?.(existing.source)
          }

          existing.started = false
        }

        const reschedule =
          !existing.started && (existing.source?.key !== source.key || existing.source?.expiresAt !== source.expiresAt)

        existing.source = source

        if (reschedule) {
          setDeadline(existing, source)
        }

        if (existing.ready && !existing.terminal) {
          presentReady(existing)
        }

        return
      }

      const slot = slots.find(candidate => candidate !== active)

      if (!slot) {
        throw new Error('Stage video layer requires two buffers')
      }

      if (slot.source && !slot.terminal) {
        events.interrupted?.(slot.source)
      }

      reset(slot)
      slot.source = source
      const generation = slot.generation
      setDeadline(slot, source)

      if (!slot.source) {
        return
      }

      void source
        .load()
        .then(lease => {
          if (disposed || slot.generation !== generation) {
            lease.release()

            return
          }

          slot.lease = lease
          slot.element.loop = source.loop
          slot.element.muted = true
          slot.element.src = lease.url
          slot.element.load()
          slot.frame = slot.element.requestVideoFrameCallback(() => {
            if (disposed || slot.generation !== generation || !slot.source) {
              return
            }

            slot.frame = null
            slot.ready = true
            setDeadline(slot, slot.source)

            if (slot.ready) {
              presentReady(slot)
            }
          })
        })
        .catch(error => {
          if (!disposed && slot.generation === generation) {
            fail(slot, String(error))
          }
        })
    },
    dispose(): void {
      disposed = true
      transition.reset()
      active = null
      removers.forEach(remove => remove())

      for (const slot of slots) {
        if (slot.source && !slot.terminal) {
          events.interrupted?.(slot.source)
        }
      }

      slots.forEach(reset)
    }
  }
}
