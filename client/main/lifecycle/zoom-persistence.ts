import path from 'node:path'

import type { App, BrowserWindow } from 'electron'

import { clamp, errorMessage } from '@runtime'

import { createPreferenceWriter, readWindowPreferences } from '../shared/utils'

const ZOOM_STEP = 0.1
const clampZoomLevel = (value: number) => (Number.isFinite(value) ? clamp(value, -9, 9) : 0)

interface ZoomPersistenceOptions {
  app: Pick<App, 'getPath'>
  rememberLog: (chunk: string) => void
}

export function createZoomPersistence({ app, rememberLog }: ZoomPersistenceOptions) {
  const fixedZoomWindows = new WeakSet<BrowserWindow>()

  const file = () => path.join(app.getPath('userData'), 'desktop-zoom.json')
  const write = createPreferenceWriter(file)
  let stored: number | undefined
  let saving = Promise.resolve()

  function setAndPersistZoomLevel(targetWin: BrowserWindow | null, zoomLevel: number): void {
    if (!targetWin || targetWin.isDestroyed()) {
      return
    }

    if (fixedZoomWindows.has(targetWin)) {
      targetWin.webContents.setZoomLevel(0)

      return
    }

    const next = clampZoomLevel(zoomLevel)
    targetWin.webContents.setZoomLevel(next)

    if (stored !== next) {
      stored = next
      saving = write({ zoomLevel: next }).catch(error => {
        if (stored === next) {
          stored = undefined
        }

        rememberLog(`[zoom] persist failed: ${errorMessage(error)}`)
      })
    }
  }

  return {
    flush: () => saving,
    lockZoom(targetWin: BrowserWindow): void {
      fixedZoomWindows.add(targetWin)

      const reset = (): void => {
        if (!targetWin.isDestroyed()) {
          targetWin.webContents.setZoomLevel(0)
          void targetWin.webContents
            .setVisualZoomLevelLimits(1, 1)
            .catch(error => rememberLog(`[zoom] desktop limits: ${errorMessage(error)}`))
        }
      }

      targetWin.webContents.on('did-finish-load', reset)
      reset()
    },
    restorePersistedZoomLevel(targetWin: BrowserWindow | null): void {
      if (!targetWin || targetWin.isDestroyed()) {
        return
      }

      if (fixedZoomWindows.has(targetWin)) {
        targetWin.webContents.setZoomLevel(0)

        return
      }

      if (stored === undefined) {
        const value = readWindowPreferences(file()).zoomLevel

        if (typeof value === 'number') {
          stored = clampZoomLevel(value)
        }
      }

      if (stored !== undefined) {
        targetWin.webContents.setZoomLevel(stored)
      }
    },
    setAndPersistZoomLevel,
    stepZoomLevel(targetWin: BrowserWindow | null, direction: -1 | 1): void {
      if (targetWin && !targetWin.isDestroyed()) {
        setAndPersistZoomLevel(targetWin, targetWin.webContents.getZoomLevel() + direction * ZOOM_STEP)
      }
    }
  }
}

export type ZoomPersistence = ReturnType<typeof createZoomPersistence>
