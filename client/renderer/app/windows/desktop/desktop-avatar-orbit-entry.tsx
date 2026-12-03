import '../../../styles.css'

import type React from 'react'
import { useLayoutEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'

import type { AvatarOrbitFrame } from '@client-shared/desktop-avatar-orbit'
import type { DesktopAvatarOrbitBridge } from '@client-shared/ipc/bridge'
import { getUiEffect, getUiPalette } from '@ipc/contracts'

import { DesktopAvatarOrbitEntries } from './desktop-avatar-orbit-entries'

function reportFailure(error: unknown): void {
  console.warn('[avatar-orbit]', error)
}

function AvatarOrbitWindow({ bridge }: { bridge: DesktopAvatarOrbitBridge }): React.JSX.Element | null {
  const [frame, setFrame] = useState<AvatarOrbitFrame | null>(null)
  const id = frame?.id
  const theme = frame?.view.theme

  useLayoutEffect(() => {
    const unsubscribe = bridge.onFrame(setFrame)
    void bridge.ready().catch(reportFailure)

    return unsubscribe
  }, [bridge])

  useLayoutEffect(() => {
    if (theme) {
      const data = document.documentElement.dataset
      data.theme = theme
      data.palette = getUiPalette(theme)
      data.effect = getUiEffect(theme)
    }
  }, [theme])

  useLayoutEffect(() => {
    if (id === undefined) {
      return
    }

    let animation = window.requestAnimationFrame(() => {
      animation = window.requestAnimationFrame(() => void bridge.painted(id).catch(reportFailure))
    })

    return () => window.cancelAnimationFrame(animation)
  }, [bridge, id])

  if (!frame) {
    return null
  }

  return (
    <DesktopAvatarOrbitEntries
      key={frame.id}
      layout={frame.layout}
      onAction={action => void bridge.action(frame.id, action).catch(reportFailure)}
      origin={frame.layout.bounds}
      surface="popup"
      view={frame.view}
    />
  )
}

const container = document.getElementById('root')
const bridge = window.desktopAvatarOrbit

if (!container || !bridge) {
  throw new Error('desktop-avatar-orbit: missing root or preload bridge')
}

createRoot(container).render(<AvatarOrbitWindow bridge={bridge} />)
