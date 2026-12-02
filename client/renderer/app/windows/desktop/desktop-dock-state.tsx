import { useStore } from '@nanostores/react'
import type React from 'react'
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { desktopPlatform, shellApi } from '@/shared/platform/desktop'
import { notifyError } from '@/shared/store/notifications'
import { $presentation } from '@/shared/store/presentation'
import { useStrings } from '@/shared/strings'
import type { DesktopBridge } from '@client-shared/ipc/bridge'

import { DesktopDockMenu } from './desktop-dock-menu'
import { DesktopDockPicker, type DockPickerMode } from './desktop-dock-picker'
import { useDesktopDockPreview } from './desktop-dock-preview'

export type DockState = Awaited<ReturnType<DesktopBridge['dock']['getState']>>
export type DockEntry = DockState['entries'][number]
export type DockTask = Awaited<ReturnType<DesktopBridge['dock']['tasks']>>[number]
export type DockMenuTarget = { id: string; pinned: boolean }
export type DockMenuState = DockMenuTarget & { x: number; bottom: number; focusMenu: boolean }
export type DockTaskMenuState = { entryId: string; loading: boolean; tasks: DockTask[] }

export interface DesktopDockController {
  accessibilityGranted: boolean
  activate: (entry: DockEntry) => void
  activateCatalog: (catalogId: string) => void
  activateTask: (entryId: string, taskId: string) => void
  activateWindow: (entryId: string, windowId: string) => void
  busy: boolean
  closeMenu: () => void
  closePicker: (restoreFocus?: boolean) => void
  closeWindows: (entry: DockEntry, windowIds: string[]) => void
  dockRef: React.RefObject<HTMLElement | null>
  dragEnabled: boolean
  dragEnd: () => void
  draggingOver: boolean
  dragStart: (entry: DockEntry, pinned: boolean, event: React.DragEvent) => void
  dropAt: (event: React.DragEvent, beforeId?: string) => void
  menu: DockMenuState | null
  menuEntry: DockEntry | undefined
  menuIndex: number
  menuTasks: DockTaskMenuState | null
  onDropFiles: (files: File[]) => void
  openMenu: (target: DockMenuTarget, button: HTMLElement, focusMenu?: boolean) => void
  openPicker: (mode: DockPickerMode, trigger: HTMLElement) => void
  picker: DockPickerMode | null
  pin: (id: string) => void
  preview: ReturnType<typeof useDesktopDockPreview>
  reorder: (from: string, to: string) => void
  setDraggingOver: (value: boolean) => void
  state: DockState
  triggerRef: React.RefObject<HTMLElement | null>
  unpin: (id: string) => void
}

const DesktopDockContext = createContext<DesktopDockController | null>(null)

export function useDesktopDock(): DesktopDockController {
  const value = useContext(DesktopDockContext)

  if (!value) {
    throw new Error('useDesktopDock 必须在 DesktopDockProvider 内使用')
  }

  return value
}

export function DesktopDockProvider({
  children,
  dockOverlayActive,
  menuEnabled,
  onBeforeOpen,
  onMenuOpenChange,
  overlayBlocked
}: {
  children: React.ReactNode
  dockOverlayActive: boolean
  menuEnabled: boolean
  onBeforeOpen: () => void
  onMenuOpenChange: (open: boolean) => void
  overlayBlocked: boolean
}): React.JSX.Element {
  const t = useStrings().desktopShell
  const presentation = useStore($presentation)
  const isMac = desktopPlatform() === 'darwin'
  const isWindows = desktopPlatform() === 'win32'

  const [state, setState] = useState<DockState>({
    entries: [],
    runningEntries: [],
    revision: -1,
    pinnedRevision: -1,
    runningStatus: 'loading',
    runningError: null
  })

  const [menu, setMenu] = useState<DockMenuState | null>(null)
  const [menuTasks, setMenuTasks] = useState<DockTaskMenuState | null>(null)
  const [picker, setPicker] = useState<DockPickerMode | null>(null)
  const [draggingOver, setDraggingOver] = useState(false)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const beginAsync = useAsyncGuard()
  const dockRef = useRef<HTMLElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const pickerEpochRef = useRef(0)
  const taskRequestRef = useRef(0)
  const draggedItem = useRef<{ id: string; pinned: boolean } | null>(null)
  useInteractiveRegion('desktop-dock-menu', menuRef, element => {
    const rect = element.getBoundingClientRect()

    return new DOMRect(rect.left, rect.top, rect.width, rect.height + 12)
  })

  const preview = useDesktopDockPreview(
    isWindows && menuEnabled && !overlayBlocked && !busy && !draggingOver && state.runningStatus === 'ready',
    presentation.stageEpoch,
    (entryId, windowId, requestId) => void run(() => shellApi().dock.activate(entryId, windowId, requestId))
  )

  const closePicker = useCallback((restoreFocus = true): void => {
    pickerEpochRef.current += 1
    setPicker(null)

    if (restoreFocus) {
      triggerRef.current?.focus()
    }
  }, [])

  const closeMenu = useCallback((): void => setMenu(null), [])

  const openPicker = (mode: DockPickerMode, trigger: HTMLElement): void => {
    preview.dismiss()
    onBeforeOpen()
    setMenu(null)
    pickerEpochRef.current += 1
    triggerRef.current = trigger
    setPicker(mode)
  }

  useEffect(() => {
    if (!menuEnabled || !dockOverlayActive) {
      setMenu(null)
      closePicker(false)
    }
  }, [closePicker, dockOverlayActive, menuEnabled])

  useEffect(() => {
    onMenuOpenChange(menu !== null || picker !== null)
  }, [menu, onMenuOpenChange, picker])

  useEffect(() => {
    if (!menu || !menuEnabled) {
      return
    }

    const close = (): void => setMenu(null)

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        close()
        triggerRef.current?.focus()
      }
    }

    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', close)

    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', close)
    }
  }, [menu, menuEnabled])

  useEffect(() => {
    if (!menu || !menu.focusMenu) {
      return
    }

    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [menu, menuTasks])

  // 选择面板自己处理遮罩点击，窗口级监听只收 Escape。
  useEffect(() => {
    if (!picker || !menuEnabled) {
      return
    }

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        closePicker()
      }
    }

    window.addEventListener('keydown', onKey)

    return () => window.removeEventListener('keydown', onKey)
  }, [closePicker, menuEnabled, picker])

  useEffect(() => {
    let disposed = false

    const apply = (next: DockState): void => {
      if (!disposed) {
        setState(previous => (next.revision >= previous.revision ? next : previous))
      }
    }

    const off = shellApi().dock.onChanged(apply)
    void shellApi()
      .dock.getState()
      .then(apply)
      .catch(error => {
        if (!disposed) {
          notifyError(error, t.dock)
        }
      })

    return () => {
      disposed = true
      off()
    }
  }, [t.dock])

  const run = async (action: () => Promise<DockState | void>, fallback = t.dock): Promise<void> => {
    if (busyRef.current) {
      return
    }

    const isLive = beginAsync()
    busyRef.current = true
    setBusy(true)

    try {
      const next = await action()

      if (next && isLive()) {
        setState(previous => (next.revision >= previous.revision ? next : previous))
      }
    } catch (error) {
      if (isLive()) {
        notifyError(error, fallback)
      }
    } finally {
      busyRef.current = false

      if (isLive()) {
        setBusy(false)
      }
    }
  }

  const activate = (entry: DockEntry): void => {
    void run(() => shellApi().dock.activate(entry.id))
  }

  const activateCatalog = (catalogId: string): void => {
    const epoch = pickerEpochRef.current
    const isLive = beginAsync()

    void run(async () => {
      await shellApi().dock.activateCatalog(catalogId)

      if (isLive() && epoch === pickerEpochRef.current) {
        closePicker(false)
      }
    }, t.appLaunchFailed)
  }

  const closeWindows = (entry: DockEntry, windowIds: string[]): void => {
    void run(() => shellApi().dock.closeWindows(entry.id, windowIds), t.closeWindow)
    setMenu(null)
  }

  const activateTask = (entryId: string, taskId: string): void => {
    setMenu(null)
    triggerRef.current?.focus()
    void run(() => shellApi().dock.activateTask(entryId, taskId), t.taskLaunchFailed)
  }

  const activateWindow = (entryId: string, windowId: string): void => {
    setMenu(null)
    triggerRef.current?.focus()
    void run(() => shellApi().dock.activate(entryId, windowId))
  }

  const pin = (id: string): void => {
    void run(() => shellApi().dock.pin(id))
    setMenu(null)
  }

  const unpin = (id: string): void => {
    void run(() => shellApi().dock.remove(id))
    setMenu(null)
  }

  const openMenu = (target: DockMenuTarget, button: HTMLElement, focusMenu = false): void => {
    if (!menuEnabled) {
      return
    }

    const rect = button.getBoundingClientRect()

    preview.dismiss()
    onBeforeOpen()
    closePicker(false)
    const workArea = isMac ? presentation.workArea : null
    const left = workArea?.x ?? 0
    const right = workArea ? workArea.x + workArea.width : window.innerWidth
    const halfWidth = Math.min(120, (right - left - 32) / 2)
    const center = Math.max(left + halfWidth + 16, Math.min(rect.left + rect.width / 2, right - halfWidth - 16))
    const requestId = taskRequestRef.current + 1
    taskRequestRef.current = requestId
    triggerRef.current = button
    setMenuTasks(isMac ? null : { entryId: target.id, loading: true, tasks: [] })
    setMenu({ ...target, focusMenu, x: center, bottom: window.innerHeight - rect.top + 12 })

    if (isMac) {
      return
    }

    void shellApi()
      .dock.tasks(target.id)
      .then(tasks => {
        if (taskRequestRef.current !== requestId) {
          return
        }

        setMenuTasks(current =>
          current?.entryId === target.id ? { entryId: target.id, loading: false, tasks } : current
        )
      })
      .catch(() => {
        if (taskRequestRef.current === requestId) {
          setMenuTasks(current =>
            current?.entryId === target.id ? { entryId: target.id, loading: false, tasks: [] } : current
          )
        }
      })
  }

  const menuIndex = state.entries.findIndex(entry => entry.id === menu?.id)

  const menuEntry = menu
    ? menu.pinned
      ? state.entries[menuIndex]
      : state.runningEntries.find(entry => entry.id === menu.id)
    : undefined

  useEffect(() => {
    if (menu && !menuEntry) {
      setMenu(null)
    }
  }, [menu, menuEntry])

  useEffect(() => {
    if (!menu) {
      taskRequestRef.current += 1
      setMenuTasks(null)
    }
  }, [menu])

  useEffect(() => {
    setMenu(null)
  }, [presentation.workArea?.x, presentation.workArea?.y, presentation.workArea?.width, presentation.workArea?.height])

  const reorder = (from: string, to: string): void => {
    const ids = state.entries.map(entry => entry.id)
    const fromIndex = ids.indexOf(from)
    const toIndex = ids.indexOf(to)

    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
      return
    }

    ids.splice(fromIndex, 1)
    ids.splice(toIndex, 0, from)
    void run(() => shellApi().dock.reorder(ids))
  }

  const dropAt = (event: React.DragEvent, beforeId?: string): void => {
    const dragged = draggedItem.current

    if (!dragged) {
      return
    }

    event.preventDefault()
    event.stopPropagation()
    draggedItem.current = null
    setDraggingOver(false)

    if (!dragged.pinned) {
      void run(() => shellApi().dock.pin(dragged.id, beforeId))

      return
    }

    if (dragged.id === beforeId) {
      return
    }

    const ids = state.entries.map(entry => entry.id).filter(id => id !== dragged.id)
    const index = beforeId === undefined ? ids.length : ids.indexOf(beforeId)

    if (index >= 0) {
      ids.splice(index, 0, dragged.id)

      if (ids.some((id, position) => id !== state.entries[position]?.id)) {
        void run(() => shellApi().dock.reorder(ids))
      }
    }
  }

  const dragStart = (entry: DockEntry, pinned: boolean, event: React.DragEvent): void => {
    setMenu(null)
    draggedItem.current = { id: entry.id, pinned }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', entry.id)
  }

  const dragEnd = (): void => {
    draggedItem.current = null
    setDraggingOver(false)
  }

  const onDropFiles = (files: File[]): void => {
    void run(() => shellApi().dock.addDroppedFiles(files))
  }

  const value: DesktopDockController = {
    accessibilityGranted: presentation.accessibility.granted,
    activate,
    activateCatalog,
    activateTask,
    activateWindow,
    busy,
    closeMenu,
    closePicker,
    closeWindows,
    dockRef,
    dragEnabled: presentation.accessibility.granted,
    dragEnd,
    draggingOver,
    dragStart,
    dropAt,
    menu,
    menuEntry,
    menuIndex,
    menuTasks,
    onDropFiles,
    openMenu,
    openPicker,
    picker,
    pin,
    preview,
    reorder,
    setDraggingOver,
    state,
    triggerRef,
    unpin
  }

  return (
    <DesktopDockContext.Provider value={value}>
      {children}
      <DesktopDockMenu dock={value} menuRef={menuRef} />
      {picker && (
        <DesktopDockPicker
          activating={busy}
          anchorRef={dockRef}
          dockRevision={state.pinnedRevision}
          key={pickerEpochRef.current}
          mode={picker}
          onActivate={activateCatalog}
          onClose={closePicker}
          onCommitted={(next, close) => {
            setState(previous => (next.revision >= previous.revision ? next : previous))

            if (close) {
              closePicker()
            }
          }}
          triggerRef={triggerRef}
        />
      )}
    </DesktopDockContext.Provider>
  )
}
