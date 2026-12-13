import { useStore } from '@nanostores/react'
import { atom, computed, type ReadableAtom } from 'nanostores'
import { createContext, type RefObject, useLayoutEffect, useMemo, useRef } from 'react'
import { flushSync } from 'react-dom'

import type { ChatMessageListItem } from './chat-runtime-types'

const PAGE = 30
export const RevealHistoryContext = createContext<(messageId: string) => void>(() => {})

interface Page {
  key: string
  start: number
  rows: ChatMessageListItem[]
  height: number
  open: boolean
  tail: boolean
}

export function firstMessageBelow(rows: NodeListOf<HTMLElement>, top: number): HTMLElement | undefined {
  let start = 0
  let end = rows.length

  // 消息行按文档顺序垂直排列，底边单调递增。
  while (start < end) {
    const middle = Math.floor((start + end) / 2)

    if (rows[middle].getBoundingClientRect().bottom > top) {
      end = middle
    } else {
      start = middle + 1
    }
  }

  return rows[start]
}

export function nearBottom(root: HTMLElement) {
  return root.scrollHeight - root.scrollTop - root.clientHeight < 64
}

function inUse(element: HTMLElement): boolean {
  const selection = window.getSelection()

  return (
    element.contains(document.activeElement) ||
    !!(selection && !selection.isCollapsed && selection.containsNode(element, true)) ||
    !!element.querySelector('details[open], [aria-expanded="true"], [data-transcript]') ||
    [...element.querySelectorAll<HTMLMediaElement>('audio,video')].some(media => !media.paused || media.currentTime > 0)
  )
}

function deferredHistory(list: ReadableAtom<ChatMessageListItem[]>) {
  const revision = atom(0)
  let previous = new Map<string, Page>()
  let fullView: 'selection' | 'find' | null = null

  const groups = computed(list, rows => {
    const next = new Map<string, Page>()

    // 回源向前插入消息时沿用已有分页边界，避免把正在交互的行移到另一个父节点。
    for (let index = 0; index < rows.length; ) {
      const start = index++
      const key = rows[start].id
      const old = previous.get(key)

      while (index < rows.length && index - start < PAGE && !previous.has(rows[index].id)) {
        index++
      }

      const tail = rows.length - start < 2 * PAGE
      const height = old?.height ?? (index - start) * 68
      next.set(key, {
        key,
        start,
        rows: rows.slice(start, index),
        height,
        tail,
        open: !!fullView || tail || !!old?.open
      })
    }

    previous = next

    return next
  })

  const pages = computed([groups, revision], current => Array.from(current.values()))

  function expand(match: (page: Page) => boolean) {
    let changed = false

    for (const page of groups.get().values()) {
      if (!page.open && match(page)) {
        page.open = true
        changed = true
      }
    }

    if (changed) {
      revision.set(revision.get() + 1)
    }

    return changed
  }

  function update(root: HTMLElement, entries: IntersectionObserverEntry[], followBottom: RefObject<boolean>) {
    const current = groups.get()
    let changed = false

    for (const { target, isIntersecting, boundingClientRect } of entries) {
      if (!(target instanceof HTMLElement)) {
        continue
      }

      const page = current.get(target.dataset.historyPage ?? '')

      if (!page || fullView || page.tail || page.open === isIntersecting) {
        continue
      }

      if (!isIntersecting) {
        if (!boundingClientRect.height || inUse(target)) {
          continue
        }

        page.height = boundingClientRect.height
      }

      page.open = isIntersecting
      changed = true
    }

    if (!changed) {
      return
    }

    // 拖动滚动条可先触发分页再派发 scroll，不能沿用上次的跟随状态。
    if (!nearBottom(root)) {
      followBottom.current = false
    }

    // 跨页快滚时浏览器可能以即将消失的占位按钮为锚点。保住已在视口中的第一条消息。
    const area = root.getBoundingClientRect()
    const anchor = firstMessageBelow(root.querySelectorAll<HTMLElement>('[data-message-key]'), area.top)
    const before = anchor?.getBoundingClientRect().top ?? Infinity
    flushSync(() => revision.set(revision.get() + 1))

    if (anchor?.isConnected && before < area.bottom) {
      root.scrollTop += anchor.getBoundingClientRect().top - before
    }
  }

  function showAll(mode: 'selection' | 'find') {
    fullView = mode
    expand(() => true)
  }

  function resume(mode: 'selection' | 'find') {
    if (fullView !== mode) {
      return false
    }

    // 查找结束时可能仍保留全选，等选区折叠后再释放页面。
    fullView = window.getSelection()?.isCollapsed === false ? 'selection' : null

    return !fullView
  }

  function reveal(messageId: string) {
    return expand(page => page.rows.some(row => row.backendMessageId === messageId))
  }

  return { groups, pages, update, showAll, resume, reveal, expand }
}

export function useHistoryPages(
  list: ReadableAtom<ChatMessageListItem[]>,
  viewport: RefObject<HTMLDivElement | null>,
  eligible: boolean
) {
  const followBottom = useRef(true)
  const history = useMemo(() => deferredHistory(list), [list])
  const groups = useStore(history.groups)
  const pages = useStore(history.pages)

  useLayoutEffect(() => {
    const root = viewport.current

    if (!eligible || !root || groups.size < 2) {
      return
    }

    const observer = new IntersectionObserver(entries => history.update(root, entries, followBottom), {
      root,
      rootMargin: '1200px 0px'
    })

    const sections = root.querySelectorAll('[data-history-page]')
    const observe = () => sections.forEach(node => observer.observe(node))
    observe()

    function resume(mode: 'selection' | 'find') {
      if (history.resume(mode)) {
        // 展开期间视口可能没动，重新观察才能收到离屏页的初始位置。
        observer.disconnect()
        observe()
      }
    }

    const selectionChanged = () => resume('selection')
    const endFind = () => resume('find')

    function onShortcut(event: KeyboardEvent) {
      const key = event.key.toLowerCase()

      if (key === 'escape') {
        endFind()
      }

      if (
        !(event.ctrlKey || event.metaKey) ||
        (key !== 'a' && key !== 'f') ||
        (event.target instanceof HTMLElement && event.target.closest('input,textarea,[contenteditable=true]'))
      ) {
        return
      }

      flushSync(() => history.showAll(key === 'a' ? 'selection' : 'find'))
    }

    window.addEventListener('keydown', onShortcut, true)
    window.addEventListener('pointerdown', endFind, true)
    document.addEventListener('selectionchange', selectionChanged)

    return () => {
      observer.disconnect()
      window.removeEventListener('keydown', onShortcut, true)
      window.removeEventListener('pointerdown', endFind, true)
      document.removeEventListener('selectionchange', selectionChanged)
    }
  }, [viewport, eligible, history, groups])

  return { pages, followBottom, expand: history.expand, revealRow: history.reveal }
}
