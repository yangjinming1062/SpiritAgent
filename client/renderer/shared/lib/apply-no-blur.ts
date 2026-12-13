import { reportPreference } from '@/shared/lib/preference'
import { definePersistedBoolean } from '@/shared/lib/storage'

const BUDGET_FRAME_MS = 1000 / 45
const DEGRADE_WINDOW_MS = 2000
const RECOVER_WINDOW_MS = 10000

const manualReduceTransparency = definePersistedBoolean({
  fallback: false,
  key: 'da.companion.reduceTransparency'
})

export const $manualReduceTransparency = manualReduceTransparency.$atom

export function setManualReduceTransparency(value: boolean): void {
  hydrateManualReduceTransparency(value)
  reportPreference('companion.reduce_transparency', value)
}

/** 水合与跨窗口回声只更新缓存，不重复上传或在登出清理时写入旧用户偏好。 */
export function hydrateManualReduceTransparency(value: boolean): void {
  manualReduceTransparency.set(value)
}

function isIntegratedGpu(): boolean {
  const canvas = document.createElement('canvas')
  const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')

  if (!gl) {
    return true
  }

  const ext = gl.getExtension('WEBGL_debug_renderer_info')

  const raw = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)

  const renderer = String(raw).toLowerCase()
  gl.getExtension('WEBGL_lose_context')?.loseContext()

  if (/nvidia|geforce|rtx|radeon rx|radeon pro|apple gpu|apple m\d/.test(renderer)) {
    return false
  }

  return /intel|uhd|iris|hd graphics|radeon graphics|mali|adreno|swiftshader|llvmpipe|microsoft basic/.test(renderer)
}

// 仅可见且允许模糊的主窗口和桌面采样。连续超时 2s 后降级，连续达标 10s 后恢复。
export function initTransparency(monitor: boolean): () => void {
  const system = window.matchMedia('(prefers-reduced-transparency: reduce)')
  const lowPower = isIntegratedGpu()
  const root = document.documentElement
  let degraded = false
  let frame = 0
  let last = 0
  let since = 0

  const tick = (now: number) => {
    const slow = now - last > BUDGET_FRAME_MS

    if (!last || slow === degraded) {
      since = 0
    } else if (!since) {
      since = now
    } else if (now - since >= (slow ? DEGRADE_WINDOW_MS : RECOVER_WINDOW_MS)) {
      degraded = slow
      root.classList.toggle('no-blur', degraded)
      since = 0
    }

    last = now
    frame = requestAnimationFrame(tick)
  }

  const update = () => {
    const forced = lowPower || system.matches || $manualReduceTransparency.get()

    if (forced) {
      degraded = false
    }

    root.classList.toggle('no-blur', forced || degraded)
    cancelAnimationFrame(frame)
    since = last = 0

    if (monitor && !document.hidden && !forced) {
      frame = requestAnimationFrame(tick)
    }
  }

  const stop = $manualReduceTransparency.subscribe(update)
  system.addEventListener('change', update)
  document.addEventListener('visibilitychange', update)

  return () => {
    stop()
    cancelAnimationFrame(frame)
    system.removeEventListener('change', update)
    document.removeEventListener('visibilitychange', update)
  }
}
