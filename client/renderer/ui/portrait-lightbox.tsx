import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { useImageActions } from '@/shared/hooks/use-image-actions'
import { useLatestRef } from '@/shared/hooks/use-latest-ref'
import { usePointerDrag } from '@/shared/hooks/use-pointer-drag'
import { Copy, Download } from '@/shared/lib/icons'
import { useStrings } from '@/shared/strings'
import { clamp } from '@runtime'

import { PreviewDialog, type PreviewDialogProps } from './preview-dialog'

const FIT = { scale: 1, x: 0, y: 0 }
const MAX_SCALE = 8
const ZOOM_STEP = 1.2

const control =
  'grid size-8 shrink-0 place-items-center rounded-full text-white/95 transition hover:bg-white/20 disabled:opacity-35 disabled:hover:bg-transparent'

interface PortraitProps extends PreviewDialogProps {
  name: string
  url: string
  onError?: () => void
}

export function PortraitLightbox(props: PortraitProps) {
  return <ImageView key={props.url} {...props} />
}

function ImageView({ url, name, onClose, onError, children, containerRef, windowId }: PortraitProps) {
  const t = useStrings()
  const labels = t.ui.lightbox
  const viewport = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const { copied, copy, error, save } = useImageActions()
  const [failed, setFailed] = useState(false)
  const [view, setView] = useState(FIT)
  const [size, setSize] = useState({ width: 0, height: 0, imageWidth: 0, imageHeight: 0 })

  useLayoutEffect(() => {
    const root = viewport.current
    const photo = image.current

    if (!root || !photo) {
      return
    }

    const measure = () => {
      setSize({
        width: root.clientWidth,
        height: root.clientHeight,
        imageWidth: photo.offsetWidth,
        imageHeight: photo.offsetHeight
      })
    }

    const observer = new ResizeObserver(measure)
    observer.observe(root)
    observer.observe(photo)
    measure()

    return () => observer.disconnect()
  }, [])

  // 平移边界取自实际绘制尺寸。切换屏幕或收起侧栏时，图片不能被留在视口之外。
  function constrain({ scale, x, y }: typeof FIT) {
    const dx = Math.max(0, (size.imageWidth * scale - size.width) / 2)
    const dy = Math.max(0, (size.imageHeight * scale - size.height) / 2)

    return { scale, x: clamp(x, -dx, dx), y: clamp(y, -dy, dy) }
  }

  function zoom(factor: number, x = 0, y = 0) {
    setView(previous => {
      const current = constrain(previous)
      const scale = clamp(current.scale * factor, 1, MAX_SCALE)
      const ratio = scale / current.scale

      return constrain({ scale, x: x + (current.x - x) * ratio, y: y + (current.y - y) * ratio })
    })
  }

  function zoomAt(factor: number, event: Pick<MouseEvent, 'clientX' | 'clientY'>) {
    const box = viewport.current?.getBoundingClientRect()

    if (box) {
      zoom(factor, event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2)
    }
  }

  const wheelZoom = useLatestRef(zoomAt)
  useEffect(() => {
    const root = viewport.current

    if (!root) {
      return
    }

    function wheel(event: WheelEvent) {
      event.preventDefault()

      if (!event.deltaY) {
        return
      }

      const delta = event.deltaY * (event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : 120)
      wheelZoom.current(Math.exp(-clamp(delta * (event.ctrlKey ? 0.01 : 0.002), -0.35, 0.35)), event)
    }

    root.addEventListener('wheel', wheel, { passive: false })

    return () => root.removeEventListener('wheel', wheel)
  }, [wheelZoom])

  const current = constrain(view)
  const pan = (dx: number, dy: number) => constrain({ ...current, x: current.x + dx, y: current.y + dy })
  const { delta, onPointerDown } = usePointerDrag({ onCommit: ({ dx, dy }) => setView(pan(dx, dy)) })
  const { scale, x, y } = pan(delta.dx, delta.dy)
  const zoomed = scale > 1

  return (
    <PreviewDialog
      containerRef={containerRef}
      name={name}
      onClose={onClose}
      onKeyDown={event => {
        if (
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.nativeEvent.isComposing ||
          event.target instanceof HTMLMediaElement
        ) {
          return
        }

        switch (event.key) {
          case '+':

          case '=':
            zoom(ZOOM_STEP)

            break

          case '-':
            zoom(1 / ZOOM_STEP)

            break

          case '0':
            setView(FIT)

            break

          case 'ArrowLeft':
            setView(pan(40, 0))

            break

          case 'ArrowRight':
            setView(pan(-40, 0))

            break

          case 'ArrowUp':
            setView(pan(0, 40))

            break

          case 'ArrowDown':
            setView(pan(0, -40))

            break

          default:
            return
        }

        event.preventDefault()
        event.stopPropagation()
      }}
      windowId={windowId}
    >
      <div className="flex w-full flex-1 min-h-0 flex-col items-center gap-2 px-2 pb-2">
        <div
          aria-label={labels.backdropAria}
          className="flex min-h-0 w-full flex-1 touch-none items-center justify-center overflow-hidden"
          onClick={event => {
            if (event.target === event.currentTarget) {
              onClose()
            }
          }}
          ref={viewport}
        >
          {failed ? (
            <p className="text-sm" role="alert">
              {t.chat.media.loadFailed}
            </p>
          ) : (
            <img
              alt={name}
              className={`block max-h-full max-w-full shrink-0 object-contain select-none ${zoomed ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
              draggable={false}
              onDoubleClick={event => {
                if (zoomed) {
                  setView(FIT)
                } else {
                  zoomAt(2.5, event)
                }
              }}
              onError={() => {
                setFailed(true)
                onError?.()
              }}
              onPointerDown={zoomed ? onPointerDown : undefined}
              ref={image}
              src={url}
              style={{ transform: `translate3d(${x}px,${y}px,0) scale(${scale})` }}
            />
          )}
        </div>
        {children ? <div className="w-full max-w-md shrink-0 px-2">{children}</div> : null}
        {!failed && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center justify-center gap-1 rounded-2xl border border-white/15 bg-white/10 p-1 text-xs backdrop-blur-md">
            <button
              aria-label={labels.zoomOut}
              className={control}
              disabled={!zoomed}
              onClick={() => zoom(1 / ZOOM_STEP)}
              title={labels.zoomOut}
              type="button"
            >
              −
            </button>
            <button
              aria-label={labels.zoomReset}
              className="h-8 min-w-14 rounded-lg px-1 tabular-nums hover:bg-white/15"
              onClick={() => setView(FIT)}
              title={labels.zoomReset}
              type="button"
            >
              {labels.zoomPercent(Math.round(scale * 100))}
            </button>
            <button
              aria-label={labels.zoomIn}
              className={control}
              disabled={scale >= MAX_SCALE}
              onClick={() => zoom(ZOOM_STEP)}
              title={labels.zoomIn}
              type="button"
            >
              +
            </button>
            <span className="h-4 w-px bg-white/20" />
            <button
              aria-label={t.selfSource.copyRefImage}
              className={control}
              onClick={() => void copy(url)}
              title={t.selfSource.copyRefImage}
              type="button"
            >
              <Copy size={16} />
            </button>
            <button
              aria-label={t.selfSource.saveRefImage}
              className={control}
              onClick={() => void save(url, name)}
              title={t.selfSource.saveRefImage}
              type="button"
            >
              <Download size={16} />
            </button>
          </div>
        )}
        <p
          className={`text-center text-[11px] text-white/75 ${!error && !copied ? '[@container(height<300px)]:hidden' : ''}`}
          role={error ? 'alert' : 'status'}
        >
          {error
            ? error === 'copy'
              ? t.selfSource.copyRefImageFailed
              : t.selfSource.saveRefImageFailed
            : copied
              ? t.selfSource.copiedRefImage
              : failed
                ? null
                : labels.zoomHint}
        </p>
      </div>
    </PreviewDialog>
  )
}
