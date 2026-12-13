import { type ReactNode, useEffect, useRef, useState } from 'react'

import { usePanelActivity } from '@/shared/context/panel-activity'

import { useResolvedMediaSrc } from './media-src'

export function MediaPreview({
  children,
  type,
  url
}: {
  children: (state: ReturnType<typeof useResolvedMediaSrc>) => ReactNode
  type: 'image' | 'video'
  url: string
}): ReactNode {
  return children(useResolvedMediaSrc({ type, url }))
}

export function DeferredMedia({
  active = true,
  retain = false,
  children,
  className
}: {
  active?: boolean
  retain?: boolean
  children: ReactNode
  className: string
}) {
  const panelActive = usePanelActivity()
  const [nearViewport, setNearViewport] = useState(false)
  const anchor = useRef<HTMLSpanElement>(null)
  const visible = active && panelActive

  useEffect(() => {
    const target = anchor.current

    if (!visible || !target) {
      return
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        setNearViewport(entry.isIntersecting)

        if (retain && entry.isIntersecting) {
          observer.disconnect()
        }
      },
      { rootMargin: '240px' }
    )

    observer.observe(target)

    return () => observer.disconnect()
  }, [retain, visible])

  return (
    <span className={className} ref={anchor}>
      {visible && nearViewport ? children : null}
    </span>
  )
}
