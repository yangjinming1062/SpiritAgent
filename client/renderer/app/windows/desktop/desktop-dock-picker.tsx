import { useStore } from '@nanostores/react'
import type React from 'react'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { AlertTriangle, Check, FolderOpen, Monitor, Pin, RefreshCw, Search, X } from '@/shared/lib/icons'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { desktopPlatform, shellApi } from '@/shared/platform/desktop'
import { $locale } from '@/shared/store/locale'
import { notifyError } from '@/shared/store/notifications'
import { $presentation } from '@/shared/store/presentation'
import { useStrings } from '@/shared/strings'
import type { DesktopBridge } from '@client-shared/ipc/bridge'
import { validDockState } from '@client-shared/ipc/desktop-presentation'

import styles from './desktop.module.css'

type Catalog = Awaited<ReturnType<DesktopBridge['dock']['catalog']>>
type CatalogItem = Catalog['items'][number]
type DockState = Awaited<ReturnType<DesktopBridge['dock']['getState']>>

const ICON_BATCH = 60
const ICON_DEBOUNCE_MS = 120
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

export type DockPickerMode = { kind: 'browse' } | { kind: 'repair'; entryId: string; name: string }

function validCatalog(catalog: Catalog, sources: Record<string, string>) {
  return (
    Number.isSafeInteger(catalog?.revision) &&
    catalog.revision > 0 &&
    Array.isArray(catalog.sources) &&
    catalog.sources.every(
      source =>
        typeof source?.ok === 'boolean' &&
        typeof source.key === 'string' &&
        Object.hasOwn(sources, source.key) &&
        Number.isSafeInteger(source.items) &&
        source.items >= 0
    ) &&
    new Set(catalog.sources.map(source => source.key)).size === catalog.sources.length &&
    Array.isArray(catalog.items) &&
    catalog.items.every(
      item =>
        typeof item?.id === 'string' &&
        !!item.id &&
        typeof item.name === 'string' &&
        typeof item.detail === 'string' &&
        typeof item.inDock === 'boolean'
    ) &&
    new Set(catalog.items.map(item => item.id)).size === catalog.items.length
  )
}

// 短行和分组标题使网格列数无法从首行推断，按相邻可见行的列位置移动。
function adjacent(row: HTMLElement, key: string): HTMLElement | null {
  const forward = key === 'ArrowRight' || key === 'ArrowDown'
  const across = key === 'ArrowLeft' || key === 'ArrowRight'
  let best: HTMLElement | null = null
  let next: Element | null = row

  while (next) {
    next = forward ? next.nextElementSibling : next.previousElementSibling

    if (!(next instanceof HTMLElement) || !next.dataset.catalogId) {
      continue
    }

    if (across) {
      return next
    }

    if (next.offsetTop === row.offsetTop) {
      continue
    }

    if (
      best &&
      (next.offsetTop !== best.offsetTop ||
        Math.abs(next.offsetLeft - row.offsetLeft) >= Math.abs(best.offsetLeft - row.offsetLeft))
    ) {
      break
    }

    best = next
  }

  return best
}

function markActive(row: HTMLElement | null, active: boolean) {
  if (!row) {
    return
  }

  row.dataset.active = String(active)

  for (const button of row.querySelectorAll('button')) {
    button.tabIndex = active ? 0 : -1
  }
}

// 字母眉题只服务拉丁名分桶：汉字在 zh-CN 序里整体位于拉丁字母之前，按规则归 #。
function bucketOf(name: string, collator: Intl.Collator): string {
  const first = name[0] ?? ''

  if (!/^\p{Script=Latin}$/u.test(first)) {
    return '#'
  }

  let bucket = '#'

  for (const letter of LETTERS) {
    if (collator.compare(name, letter) < 0) {
      break
    }

    bucket = letter
  }

  return bucket
}

export function DesktopDockPicker({
  activating,
  anchorRef,
  dockRevision,
  mode,
  onActivate,
  onClose,
  onCommitted,
  triggerRef
}: {
  activating: boolean
  /** 观察 Dock 尺寸，固定程序改变底栏宽度时同步入口位置。 */
  anchorRef: React.RefObject<HTMLElement | null>
  /** 固定配置版本：窗口与图标更新不触发目录查询。 */
  dockRevision: number
  mode: DockPickerMode
  onActivate: (catalogId: string) => void
  onClose: (restoreFocus?: boolean) => void
  /** 目录修复成功后关闭；固定和文件对话框取消时保留面板。 */
  onCommitted: (state: DockState, close: boolean) => void
  triggerRef: React.RefObject<HTMLElement | null>
}): React.JSX.Element {
  const t = useStrings().desktopShell
  const presentation = useStore($presentation)
  const workArea = desktopPlatform() === 'darwin' ? presentation.workArea : null
  const locale = useStore($locale)
  const beginAsync = useAsyncGuard()
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [failed, setFailed] = useState(false)
  const [query, setQuery] = useState('')
  const [icons, setIcons] = useState<Record<string, string | null>>({})
  const [viewportIds, setViewportIds] = useState<string[]>([])
  const activeRow = useRef<HTMLElement | null>(null)
  const [busy, setBusy] = useState(false)

  const [position, setPosition] = useState(() => ({
    arrowX: window.innerWidth / 2,
    bottom: 98,
    left: window.innerWidth / 2
  }))

  const listRef = useRef<HTMLUListElement>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const restoreSearchFocusRef = useRef(false)
  const browsingRef = useRef(false)
  const busyRef = useRef(false)
  const catalogRequestRef = useRef(0)
  const catalogRevisionRef = useRef<number | undefined>(undefined)
  useInteractiveRegion('desktop-dock-picker', pickerRef, element => {
    const rect = element.getBoundingClientRect()

    return new DOMRect(rect.left, rect.top, rect.width, rect.height + 12)
  })

  useLayoutEffect(() => {
    const positionPicker = (): void => {
      const anchor = (triggerRef.current ?? anchorRef.current)?.getBoundingClientRect()
      const safeLeft = workArea?.x ?? 0
      const safeRight = workArea ? workArea.x + workArea.width : window.innerWidth
      const width = Math.min(640, safeRight - safeLeft - 32)
      const dockTop = anchor?.top ?? window.innerHeight - 82
      const center = anchor ? anchor.left + anchor.width / 2 : window.innerWidth / 2
      const left = Math.max(safeLeft + width / 2 + 16, Math.min(center, safeRight - width / 2 - 16))

      setPosition({
        // 尖角对准触发钮中心；面板被安全区夹取时尖角退到面板内侧。
        arrowX: Math.max(24, Math.min(width - 24, center - left + width / 2)),
        bottom: window.innerHeight - dockTop + 12,
        left
      })
    }

    positionPicker()

    const observer = new ResizeObserver(positionPicker)

    if (anchorRef.current) {
      observer.observe(anchorRef.current)
    }

    if (triggerRef.current) {
      observer.observe(triggerRef.current)
    }

    window.addEventListener('resize', positionPicker)

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', positionPicker)
    }
  }, [anchorRef, triggerRef, workArea])

  useEffect(() => {
    const outside = (event: PointerEvent): void => {
      if (
        event.target instanceof Node &&
        !pickerRef.current?.contains(event.target) &&
        !triggerRef.current?.contains(event.target)
      ) {
        onClose(false)
      }
    }

    const blur = (): void => {
      if (!browsingRef.current) {
        onClose(false)
      }
    }

    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('blur', blur)

    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('blur', blur)
    }
  }, [onClose, triggerRef])

  const trimmed = query.trim().toLowerCase()

  const collator = useMemo(() => new Intl.Collator(locale === 'en' ? 'en' : 'zh-CN'), [locale])

  const ordered = useMemo(
    () => (catalog?.items ?? []).toSorted((a, b) => collator.compare(a.name, b.name)),
    [catalog, collator]
  )

  const { groups, visible } = useMemo(() => {
    const sorted = trimmed
      ? ordered.filter(item => item.name.toLowerCase().includes(trimmed) || item.detail.toLowerCase().includes(trimmed))
      : ordered

    if (trimmed) {
      return { groups: [{ items: sorted, key: null }], visible: sorted }
    }

    const buckets = new Map<string, CatalogItem[]>()

    for (const item of sorted) {
      const key = bucketOf(item.name, collator)
      const bucket = buckets.get(key)

      if (bucket) {
        bucket.push(item)
      } else {
        buckets.set(key, [item])
      }
    }

    return { groups: Array.from(buckets, ([key, items]) => ({ items, key })), visible: sorted }
  }, [ordered, collator, trimmed])

  const loadCatalog = useCallback(
    async (force = false): Promise<void> => {
      const request = ++catalogRequestRef.current
      const isLive = beginAsync()

      if (force) {
        // 重扫废弃目录句柄，图标与选择不能沿用。
        catalogRevisionRef.current = undefined
        setCatalog(null)
        setIcons({})
        activeRow.current = null
        setFailed(false)
      }

      try {
        const next = await shellApi().dock.catalog(force, catalogRevisionRef.current)

        if (isLive() && request === catalogRequestRef.current) {
          if (!validCatalog(next, t.pickSources)) {
            throw new Error(t.pickLoadFailed)
          }

          if (catalogRevisionRef.current !== next.revision) {
            setIcons({})
          }

          const focusedRow = document.activeElement?.closest<HTMLElement>('[data-catalog-id]')

          restoreSearchFocusRef.current = Boolean(
            focusedRow &&
            listRef.current?.contains(focusedRow) &&
            !next.items.some(item => item.id === focusedRow.dataset.catalogId)
          )
          catalogRevisionRef.current = next.revision
          setCatalog(next)
          setFailed(false)
        }
      } catch (error) {
        if (isLive() && request === catalogRequestRef.current) {
          setFailed(true)
          notifyError(error, t.dock)
        }
      }
    },
    [beginAsync, t.dock, t.pickLoadFailed, t.pickSources]
  )

  useEffect(() => {
    void loadCatalog()
  }, [dockRevision, loadCatalog])

  useLayoutEffect(() => {
    if (restoreSearchFocusRef.current) {
      restoreSearchFocusRef.current = false

      if (document.activeElement === document.body) {
        searchRef.current?.focus()
      }
    }
  }, [catalog])

  useEffect(() => {
    const list = listRef.current

    if (!list) {
      setViewportIds([])

      return
    }

    const intersecting = new Set<string>()

    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.catalogId

          if (!id) {
            continue
          }

          if (entry.isIntersecting) {
            intersecting.add(id)
          } else {
            intersecting.delete(id)
          }
        }

        setViewportIds([...intersecting])
      },
      { root: list, rootMargin: '80px 0px' }
    )

    for (const item of list.querySelectorAll('[data-catalog-id]')) {
      observer.observe(item)
    }

    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    const pending = viewportIds.filter(id => !(id in icons)).slice(0, ICON_BATCH)

    if (!catalog || !pending.length) {
      return
    }

    let disposed = false
    const isLive = beginAsync()
    const scanRevision = catalog.revision

    const timer = window.setTimeout(() => {
      void shellApi()
        .dock.catalogIcons(pending)
        .then(next => {
          if (!disposed && isLive() && scanRevision === catalogRevisionRef.current) {
            setIcons(current => ({
              ...current,
              ...Object.fromEntries(pending.map(id => [id, next[id] ?? null]))
            }))
          }
        })
        .catch(() => {
          if (!disposed && isLive() && scanRevision === catalogRevisionRef.current) {
            // 图标失败只使用占位图，不阻塞程序启动或重复读取失败项。
            setIcons(current => ({ ...current, ...Object.fromEntries(pending.map(id => [id, null])) }))
          }
        })
    }, ICON_DEBOUNCE_MS)

    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [beginAsync, catalog, icons, viewportIds])

  const selectRow = (row: HTMLElement | null) => {
    if (activeRow.current !== row) {
      markActive(activeRow.current, false)
      activeRow.current = row
      markActive(row, true)
    }
  }

  useLayoutEffect(() => {
    const list = listRef.current
    const focused = document.activeElement?.closest<HTMLElement>('[data-catalog-id]')
    selectRow(
      focused && list?.contains(focused) ? focused : (list?.querySelector<HTMLElement>('[data-catalog-id]') ?? null)
    )
  }, [visible])

  const run = async (action: () => Promise<DockState>, fromFiles = false): Promise<void> => {
    if (busyRef.current || activating) {
      return
    }

    const isLive = beginAsync()
    busyRef.current = true
    setBusy(true)

    try {
      const next = await action()

      if (isLive()) {
        if (!validDockState(next)) {
          throw new Error(t.pickLoadFailed)
        }

        onCommitted(next, mode.kind === 'repair' && (!fromFiles || next.pinnedRevision !== dockRevision))

        if (mode.kind === 'browse' && !fromFiles && next.pinnedRevision === dockRevision) {
          await loadCatalog()
        }
      }
    } catch (error) {
      if (isLive()) {
        notifyError(error, t.dock)
        void loadCatalog()
      }
    } finally {
      busyRef.current = false

      if (isLive()) {
        setBusy(false)
      }
    }
  }

  const choose = (item: CatalogItem | undefined): void => {
    if (!item || busyRef.current || activating) {
      return
    }

    if (mode.kind === 'browse') {
      onActivate(item.id)
    } else {
      void run(() => shellApi().dock.repairWithCatalog(mode.entryId, item.id))
    }
  }

  const pin = (item: CatalogItem): void => {
    if (!item.inDock) {
      void run(() => shellApi().dock.addFromCatalog([item.id]))
    }
  }

  const browse = (): void => {
    void run(async () => {
      browsingRef.current = true

      try {
        return await (mode.kind === 'browse'
          ? shellApi().dock.addFromFiles()
          : shellApi().dock.repairWithFiles(mode.entryId))
      } finally {
        browsingRef.current = false
      }
    }, true)
  }

  const edgeItem = (last: boolean) => {
    const list = listRef.current

    return last ? list?.lastElementChild : list?.querySelector('[data-catalog-id]')
  }

  const focusItem = (row: Element | null | undefined): void => {
    const button = row?.querySelector<HTMLButtonElement>('[data-catalog-launch]')

    if (button) {
      button.focus({ preventScroll: true })
      button.scrollIntoView({ block: 'nearest' })
    }
  }

  const navigate = (event: React.KeyboardEvent<HTMLUListElement>) => {
    const { key } = event

    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key) || !activeRow.current) {
      return
    }

    event.preventDefault()
    focusItem(key === 'Home' || key === 'End' ? edgeItem(key === 'End') : adjacent(activeRow.current, key))
  }

  const unreadable = (catalog?.sources ?? []).filter(source => !source.ok)
  const status = catalog === null ? (failed ? t.pickLoadFailed : t.pickLoading) : null
  const disabled = busy || activating || (!catalog && !failed)
  const browseLabel = mode.kind === 'browse' ? t.pickBrowsePin : t.pickBrowse

  return (
    <div
      aria-label={mode.kind === 'browse' ? t.allApps : t.pickRepair}
      className={styles.dockPicker}
      data-mode={mode.kind}
      id="desktop-apps-panel"
      ref={pickerRef}
      role="dialog"
      style={
        {
          '--dock-picker-arrow-x': `${position.arrowX}px`,
          '--dock-picker-bottom': `${position.bottom}px`,
          left: position.left
        } as React.CSSProperties
      }
    >
      <div aria-hidden="true" className={styles.dockPickerArrow} />
      <header className={styles.dockPickerBar}>
        <div className={styles.dockPickerTitle}>
          <strong>{mode.kind === 'browse' ? t.allApps : t.pickRepair}</strong>
          <span className={styles.dockPickerCount}>{`${visible.length} ${t.pickCount}`}</span>
        </div>
        <div className={styles.dockPickerActions}>
          <button
            aria-label={t.pickRescan}
            disabled={disabled}
            onClick={() => {
              void loadCatalog(true)
            }}
            title={t.pickRescan}
            type="button"
          >
            <RefreshCw size={14} />
          </button>
          <button aria-label={browseLabel} disabled={disabled} onClick={browse} title={browseLabel} type="button">
            <FolderOpen size={14} />
          </button>
          <button aria-label={t.close} onClick={() => onClose(true)} title={t.close} type="button">
            <X size={14} />
          </button>
        </div>
      </header>
      {mode.kind === 'repair' && (
        <p className={styles.dockPickerRepairHint} title={mode.name}>
          {t.pickRepairFor.replace('{name}', mode.name)}
        </p>
      )}
      <div className={styles.dockPickerSearch}>
        <Search size={14} />
        <input
          aria-label={t.pickSearch}
          autoFocus
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) {
              return
            }

            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              focusItem(edgeItem(event.key === 'ArrowUp'))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              choose(visible.find(item => item.id === activeRow.current?.dataset.catalogId) ?? visible[0])
            }
          }}
          placeholder={t.pickSearch}
          ref={searchRef}
          type="search"
          value={query}
        />
        {query && (
          <button
            aria-label={t.pickClearSearch}
            className={styles.dockPickerClear}
            onClick={() => {
              setQuery('')
              searchRef.current?.focus()
            }}
            title={t.pickClearSearch}
            type="button"
          >
            <X size={12} />
          </button>
        )}
      </div>
      {unreadable.length > 0 && (
        <p className={styles.dockPickerNote} role="status">
          <AlertTriangle aria-hidden size={12} />
          {t.pickSourceFailed(unreadable.map(source => t.pickSources[source.key]))}
        </p>
      )}
      {status ? (
        <p className={styles.dockPickerStatus} role="status">
          {status}
        </p>
      ) : (
        <ul
          aria-busy={disabled}
          className={mode.kind === 'browse' ? styles.dockPickerGrid : styles.dockPickerList}
          onFocus={event => selectRow(event.target.closest('[data-catalog-id]'))}
          onKeyDown={navigate}
          ref={listRef}
        >
          {groups.map(group => (
            <Fragment key={group.key ?? 'flat'}>
              {group.key && (
                <li aria-hidden="true" className={styles.dockPickerGroup}>
                  {group.key}
                </li>
              )}
              {group.items.map(item => (
                <li
                  className={mode.kind === 'browse' ? styles.dockPickerTile : styles.dockPickerRow}
                  data-catalog-id={item.id}
                  key={item.id}
                >
                  <button
                    aria-disabled={disabled}
                    aria-label={item.name}
                    className={styles.dockPickerLaunch}
                    data-catalog-launch
                    onClick={() => choose(item)}
                    tabIndex={-1}
                    title={`${item.name}\n${item.detail}`}
                    type="button"
                  >
                    <span className={styles.dockPickerIcon}>
                      {icons[item.id] ? (
                        <img
                          alt=""
                          onError={() => setIcons(current => ({ ...current, [item.id]: null }))}
                          src={icons[item.id] ?? undefined}
                        />
                      ) : (
                        <Monitor size={28} />
                      )}
                    </span>
                    <span className={styles.dockPickerText}>
                      <span className={styles.dockPickerName}>{item.name}</span>
                      {mode.kind === 'repair' && <span className={styles.dockPickerDetail}>{item.detail}</span>}
                    </span>
                  </button>
                  {mode.kind === 'browse' && (
                    <button
                      aria-disabled={disabled || item.inDock}
                      aria-label={`${item.inDock ? t.pickPinned : t.pinApp} · ${item.name}`}
                      className={styles.dockPickerPin}
                      data-pinned={item.inDock}
                      onClick={() => pin(item)}
                      tabIndex={-1}
                      title={item.inDock ? t.pickPinned : t.pinApp}
                      type="button"
                    >
                      {item.inDock ? <Check size={12} /> : <Pin size={12} />}
                    </button>
                  )}
                </li>
              ))}
            </Fragment>
          ))}
          {visible.length === 0 && (
            <li className={styles.dockPickerEmpty}>
              <span>{t.pickEmpty}</span>
              <span className={styles.dockPickerEmptyHint}>{t.pickEmptyHint}</span>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
