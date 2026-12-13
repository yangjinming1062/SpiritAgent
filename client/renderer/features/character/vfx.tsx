import { registerStorageClearHandler } from '@/shared/lib/storage'

const symbols = { heart: '💖', music_notes: '🎵', sleep_zzz: '💤' }
type VfxType = keyof typeof symbols

let host: HTMLDivElement | null = null

const bindHost = (element: HTMLDivElement | null) => {
  host = element
}

export function clearVfx(type: VfxType): void {
  host?.querySelectorAll(`[data-effect="${type}"]`).forEach(item => item.remove())
}

registerStorageClearHandler(() => {
  host?.replaceChildren()
})

// 位移由合成器按时长插值，避免高刷新率屏幕上粒子飞得更快。
export function emitVfx(type: VfxType, { nx = 0.5, ny = 0.25, count = 3 } = {}): void {
  if (!host) {
    return
  }

  const { clientWidth, clientHeight } = host
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches

  for (let i = 0; i < count; i++) {
    const item = document.createElement('span')
    item.dataset.effect = type
    item.textContent = symbols[type]
    Object.assign(item.style, {
      position: 'absolute',
      left: `${nx * 100 + (Math.random() - 0.5) * 24}%`,
      top: `${ny * 100 + (Math.random() - 0.5) * 16}%`,
      fontSize: type === 'heart' ? '24px' : '22px',
      lineHeight: '1',
      textShadow: '0 2px 4px rgba(0,0,0,.28)',
      translate: '-50% -50%',
      scale: String(0.8 + Math.random() * 0.4)
    })
    host.append(item)
    const dx = (Math.random() - 0.5) * 0.32 * clientWidth
    const dy = -(0.32 + Math.random() * 0.4) * clientHeight

    const effect = item.animate(
      {
        opacity: [0, 1, 0.75, 0.5, 0.25, 0],
        transform: still ? ['none', 'none'] : ['none', `translate(${dx}px, ${dy}px) rotate(${Math.random() - 0.5}rad)`]
      },
      1600
    )

    effect.onfinish = () => item.remove()
  }
}

export function SpriteVfxOverlay(): React.JSX.Element {
  return (
    <div
      aria-hidden="true"
      className="sprite-vfx-overlay pointer-events-none absolute inset-0 z-50 select-none"
      ref={bindHost}
    />
  )
}
