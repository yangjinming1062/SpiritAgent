import { useStore } from '@nanostores/react'
import { useEffect, useRef, useState } from 'react'

import {
  $spatialPos,
  $spatialScale,
  $spriteContentRect,
  $viewport,
  computeOverlayAnchorBesideSprite
} from '@/features/character'
import {
  $companionSessionId,
  CallSurface,
  ConversationInput,
  ConversationSurface,
  ConversationViewProvider,
  ensureCompanionSession,
  getConversationRuntime,
  useChatInput,
  useIsReadOnlySession
} from '@/features/conversation'
import { useAsyncGuard } from '@/shared/hooks/use-async-guard'
import { usePointerDrag } from '@/shared/hooks/use-pointer-drag'
import { useReconnectReload } from '@/shared/hooks/use-reconnect-reload'
import { Home, X } from '@/shared/lib/icons'
import { useInteractiveRegion } from '@/shared/lib/interactive-regions'
import { $whisperOpen } from '@/shared/store/chat-visibility'
import { $gatewayState } from '@/shared/store/gateway'
import { $spriteStageShown, $surfaceOpen, requestOpenSurface } from '@/shared/store/surfaces'
import { useStrings } from '@/shared/strings'
import { ErrorBanner } from '@/ui'
import { clamp } from '@runtime'

import { $whisperOffset } from './whisper-store'

const WHISPER_WIDTH = 380
const WHISPER_HEIGHT = 540
const WHISPER_GAP = 12
const HEADER_HEIGHT = 34

// 外层只负责可见性判定；所有 hook 集中在内层，仅在打开时挂载。
export function WhisperOverlay(): React.JSX.Element | null {
  const open = useStore($whisperOpen)
  const surfaceOpen = useStore($surfaceOpen)

  if (!open || surfaceOpen) {
    return null
  }

  return <WhisperOverlayContent />
}

function WhisperOverlayContent(): React.JSX.Element {
  const sessionId = useStore($companionSessionId)
  const runtime = getConversationRuntime(sessionId)
  const kind = useStore(runtime.$chatSessionKind)
  const preset = useStore(runtime.$chatSessionPresetId)
  const hydrated = useStore(runtime.$historyHydrated)
  const ready = !!sessionId && hydrated && kind === 'special' && preset === 'companion'
  const visible = useStore($spriteStageShown)
  const [failedAt, setFailedAt] = useState<number | null>(null)
  const { reloadKey, reload } = useReconnectReload()
  const begin = useAsyncGuard()
  const dict = useStrings()

  useEffect(() => {
    if (!visible || failedAt === reloadKey || (ready && failedAt === null)) {
      return
    }

    const current = begin()
    void ensureCompanionSession().then(id => {
      if (current()) {
        setFailedAt(id ? null : reloadKey)
      }
    })
  }, [visible, ready, reloadKey, failedAt, begin])

  const notice = failedAt === reloadKey && (
    <ErrorBanner
      message={dict.chat.nav.loadFailed}
      onRetry={reload}
      retryLabel={dict.common.retry}
      tone="danger"
      variant="bar"
    />
  )

  if (!ready) {
    return (
      <WhisperPositioner>
        <div className="grid flex-1 place-items-center p-4 text-sm text-muted">
          {notice || <span role="status">{dict.common.loading}</span>}
        </div>
      </WhisperPositioner>
    )
  }

  return (
    <ConversationViewProvider receiveExternalAttachments sessionId={sessionId} viewId="whisper" visible={visible}>
      <WhisperThread notice={notice} />
    </ConversationViewProvider>
  )
}

function WhisperThread({ notice }: { notice: React.ReactNode }): React.JSX.Element {
  const gatewayState = useStore($gatewayState)
  const scrollRef = useRef<HTMLDivElement>(null)
  const isReadOnlySession = useIsReadOnlySession()
  const input = useChatInput({ isReadOnlySession })

  return (
    <WhisperPositioner onDrop={input.handleDrop}>
      {notice}
      <CallSurface enabled={!isReadOnlySession && gatewayState === 'open'}>
        {(onStartCall, callOpen) => (
          <div className={`flex min-h-0 flex-1 flex-col ${callOpen ? 'sa-call-covered' : ''}`} inert={callOpen}>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <ConversationSurface scrollRef={scrollRef} variant="companion" />
            </div>
            <div className="shrink-0">
              <ConversationInput {...input.inputProps} onStartCall={onStartCall} variant="companion" />
            </div>
          </div>
        )}
      </CallSurface>
    </WhisperPositioner>
  )
}

// 定位层只订阅空间 atoms 与拖拽 delta；children 由内容层创建，引用稳定即跳过对话子树重渲染。
function WhisperPositioner({
  children,
  onDrop
}: {
  children: React.ReactNode
  onDrop?: (e: React.DragEvent) => void
}): React.JSX.Element {
  const pos = useStore($spatialPos)
  const scale = useStore($spatialScale)
  const viewport = useStore($viewport)
  const contentRect = useStore($spriteContentRect)
  const baseOffset = useStore($whisperOffset) ?? { dx: 0, dy: 0 }

  const containerRef = useRef<HTMLDivElement>(null)

  useInteractiveRegion('whisper-overlay', containerRef)

  const dict = useStrings()
  const margin = 8
  const width = clamp(viewport.width - margin * 2, 1, WHISPER_WIDTH)
  const height = clamp(viewport.height - margin * 2, 1, WHISPER_HEIGHT)

  const anchor = computeOverlayAnchorBesideSprite({
    gap: WHISPER_GAP,
    overlayH: height,
    overlayW: width,
    anchorRect: contentRect,
    pos,
    scale,
    verticalRatio: 0.05,
    vh: viewport.height,
    vw: viewport.width
  })

  // 先约束上次拖拽的偏移，换屏后第一次拖动不会跳回旧视口。
  const fit = (dx: number, dy: number) => ({
    dx: clamp(dx, margin - anchor.left, viewport.width - margin - width - anchor.left),
    dy: clamp(dy, margin - anchor.top, viewport.height - margin - height - anchor.top)
  })

  const offset = fit(baseOffset.dx, baseOffset.dy)

  const { delta, onPointerDown: onHeaderPointerDown } = usePointerDrag({
    onCommit: ({ dx, dy }) => $whisperOffset.set(fit(offset.dx + dx, offset.dy + dy))
  })

  const { dx, dy } = fit(offset.dx + delta.dx, offset.dy + delta.dy)

  return (
    <div
      className="fixed z-40 flex flex-col overflow-hidden rounded-2xl border border-line-hairline bg-surface-card/85 shadow-2xl backdrop-blur-glass backdrop-saturate-180"
      onDragOver={e => {
        if (onDrop && e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
        }
      }}
      onDrop={onDrop}
      ref={containerRef}
      style={{
        height,
        left: `${anchor.left}px`,
        pointerEvents: 'auto',
        top: `${anchor.top}px`,
        transform: `translate3d(${dx}px, ${dy}px, 0)`,
        width
      }}
    >
      <div
        className="flex shrink-0 cursor-move touch-none items-center justify-end px-2"
        onPointerDown={onHeaderPointerDown}
        style={{ height: `${HEADER_HEIGHT}px` }}
      >
        <button
          aria-label={dict.life.title}
          className="mr-auto flex items-center gap-1 rounded px-1 text-xs text-muted hover:bg-fill-hover"
          onClick={() => {
            void requestOpenSurface({ location: { page: 'life', section: 'now' }, focus: { page: 'life' } })
          }}
          onPointerDown={event => event.stopPropagation()}
          type="button"
        >
          <Home size={13} />
          {dict.life.title}
        </button>
        <button
          aria-label={dict.whisper.close}
          className="flex size-7 items-center justify-center rounded-lg text-muted transition hover:bg-fill-hover hover:text-strong"
          onClick={() => $whisperOpen.set(false)}
          onPointerDown={e => e.stopPropagation()}
          type="button"
        >
          <X className="size-4" />
        </button>
      </div>
      {children}
    </div>
  )
}
