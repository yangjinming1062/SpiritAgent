import type React from 'react'
import { useLayoutEffect, useRef } from 'react'

import type { IconComponent } from '@/shared/lib/icons'

import styles from './section-shell.module.css'

export interface SectionEntry<T extends string> {
  id: T
  icon: IconComponent
  label: string
  /** 一行职责说明；不传时目录项与只带标签的形态一致。 */
  hint?: string
  unread?: boolean
}

// 一级页面的分区外壳：宽屏左侧分区栏、窄屏顶部按钮；只提供页签时不渲染侧栏。
// 每个位置各自记住滚动位置：默认按分区，可用 scrollKey 细分。内容自管滚动（bounded）或由壳滚动（默认）由页面决定。
export function SectionShell<T extends string>({
  activeId,
  ariaLabel,
  bounded = false,
  children,
  entries,
  onSelect,
  scrollKey,
  tabs
}: {
  activeId: T
  ariaLabel: string
  bounded?: boolean
  children: React.ReactNode
  entries?: ReadonlyArray<SectionEntry<T>>
  onSelect?: (id: T) => void
  scrollKey?: string
  tabs?: React.ReactNode
}): React.JSX.Element {
  const scroller = useRef<HTMLDivElement>(null)
  const directory = useRef<HTMLElement>(null)
  const positions = useRef<Record<string, number>>({})
  const positionKey = scrollKey ?? activeId

  useLayoutEffect(() => {
    const element = scroller.current
    const savedPositions = positions.current

    if (element) {
      element.scrollTop = savedPositions[positionKey] ?? 0
    }

    const navigation = directory.current

    const revealSelection = (): void => {
      if (navigation && navigation.scrollWidth > navigation.clientWidth) {
        navigation.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      }
    }

    const observer = new ResizeObserver(revealSelection)

    if (navigation) {
      observer.observe(navigation)
    }

    revealSelection()

    return () => {
      observer.disconnect()

      if (element) {
        savedPositions[positionKey] = element.scrollTop
      }
    }
  }, [positionKey])

  return (
    <div className={styles.layout}>
      <div className={styles.shell}>
        {entries && entries.length > 0 && (
          <nav aria-label={ariaLabel} className={styles.directory} data-section-navigation ref={directory}>
            {entries.map(({ id, icon: Icon, label, hint, unread }) => (
              <button
                aria-current={activeId === id ? 'page' : undefined}
                className={styles.category}
                key={id}
                onClick={() => onSelect?.(id)}
                type="button"
              >
                <Icon aria-hidden="true" size={18} />
                <span className={styles.textBlock}>
                  <span className={styles.label}>{label}</span>
                  {hint ? <span className={styles.hint}>{hint}</span> : null}
                </span>
                {unread ? <span aria-hidden="true" className={styles.unreadDot} /> : null}
              </button>
            ))}
          </nav>
        )}
        <div className={styles.contentColumn}>
          {tabs ? <div className={styles.tabs}>{tabs}</div> : null}
          <div className={bounded ? styles.bounded : styles.scroller} ref={scroller}>
            <div className={bounded ? styles.boundedContent : styles.content}>{children}</div>
          </div>
        </div>
      </div>
    </div>
  )
}
