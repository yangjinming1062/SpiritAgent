import type { DockState } from '@ipc/contracts'

export interface ApplicationEligibility {
  current: () => boolean
  continuation: () => boolean
}

/** 原生窗口信息只在主进程内流转；渲染层只接收 Dock 投影。 */
export interface RunningApplicationWindow {
  id: string
  appId: string
  target: string | null
  name: string
  title: string
  minimized: boolean
  onDesktopDisplay: boolean
  lastActive: number
}

export interface RunningApplicationsState {
  status: DockState['runningStatus']
  error: string | null
  windows: RunningApplicationWindow[]
}

export function sameRunningWindows(previous: RunningApplicationWindow[], next: RunningApplicationWindow[]) {
  return (
    previous.length === next.length &&
    previous.every((a, i) => {
      const b = next[i]

      return (
        !!b &&
        a.id === b.id &&
        a.appId === b.appId &&
        a.lastActive === b.lastActive &&
        a.minimized === b.minimized &&
        a.onDesktopDisplay === b.onDesktopDisplay &&
        a.title === b.title &&
        a.name === b.name &&
        a.target === b.target
      )
    })
  )
}
