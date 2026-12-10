import '../../../styles.css'

import { useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'

import { createDesktopPlayer } from './player/engine'

function DesktopWallpaper() {
  const first = useRef<HTMLVideoElement>(null)
  const second = useRef<HTMLVideoElement>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  const poster = useRef<HTMLImageElement>(null)
  const transitionFrame = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const firstVideo = first.current
    const secondVideo = second.current
    const fill = backdrop.current
    const still = poster.current
    const transition = transitionFrame.current

    if (!firstVideo || !secondVideo || !fill || !still || !transition) {
      throw new Error('Desktop background bridge is unavailable')
    }

    return createDesktopPlayer({
      first: firstVideo,
      second: secondVideo,
      backdrop: fill,
      poster: still,
      transitionFrame: transition
    })
  }, [])

  const videoStyle = {
    position: 'absolute',
    left: 0,
    top: 0,
    width: '100%',
    height: '100%',
    objectFit: 'contain',
    zIndex: 1,
    opacity: 0
  } as const

  return (
    <div
      aria-hidden="true"
      style={{ position: 'fixed', inset: 0, overflow: 'hidden', backgroundColor: 'var(--ui-app-bg)' }}
    >
      <div
        ref={backdrop}
        style={{
          position: 'absolute',
          inset: -32,
          backgroundPosition: 'center',
          backgroundSize: 'cover',
          filter: 'blur(24px) brightness(.6)',
          transition: 'filter 1s ease'
        }}
      />
      <img alt="" ref={poster} style={{ ...videoStyle, transition: 'filter 1s ease' }} />
      <video muted playsInline preload="auto" ref={first} style={{ ...videoStyle, transition: 'filter 1s ease' }} />
      <video muted playsInline preload="auto" ref={second} style={{ ...videoStyle, transition: 'filter 1s ease' }} />
      <canvas ref={transitionFrame} style={{ ...videoStyle, zIndex: 2, pointerEvents: 'none' }} />
    </div>
  )
}

const root = document.getElementById('root')

if (!root) {
  throw new Error('desktop-background: missing root element')
}

createRoot(root).render(<DesktopWallpaper />)
