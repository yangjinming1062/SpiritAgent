import { useStore } from '@nanostores/react'
import type React from 'react'
import { type ClipboardEvent, useCallback, useEffect, useId, useRef, useState } from 'react'

import { useActionMenu } from '@/shared/hooks/use-anchored-menu'
import {
  FileText,
  FolderOpen,
  ImageIcon,
  Mic,
  Phone,
  Plus,
  Send,
  Slash,
  SquareFilled,
  Video,
  X
} from '@/shared/lib/icons'
import {
  $slashCommandMeta,
  fetchSlashCommandMeta,
  fuzzyFilterCommands,
  type SlashCommandMeta,
  slashQuery
} from '@/shared/lib/slash-commands'
import { cn } from '@/shared/lib/utils'
import { $locale } from '@/shared/store/locale'
import { useStrings } from '@/shared/strings'
import type { PendingAttachment } from '@client-shared/ipc/ui-state'
import type { ChatAttachment } from '@protocol'

import { LoadingQuote, quoteCopy } from '../../../../shared/chat-quotes'

import { pickAttachment, retryVideo } from './chat-attach-picker'
import type { ConversationVariant } from './chat-dock-message-bubble'
import { EditRetainedAttachments, PendingAttachmentView } from './chat-pending-attachment'
import { useConversationView } from './conversation-view'
import { ChatQuoteStrip } from './quoted-message'
import { SlashCommandPopover } from './slash-command-popover'

interface ChatSubmitState {
  checkSubmission: boolean
  canStop: boolean
  editAttachments?: ChatAttachment[]
  editMessageId?: string
  isGenerating: boolean
  isReadOnlySession: boolean
  pending: PendingAttachment[]
  recording: boolean
  uploadingVoice: boolean
  sending: boolean
  stopping?: boolean
  text: string
}

export interface ConversationInputProps {
  onCancelEdit: () => void
  onDrop: (e: React.DragEvent) => void
  onPaste: (e: ClipboardEvent) => void | Promise<void>
  cancelRecording: () => void
  startRecording: () => void
  stopRecording: () => void
  onSend: () => void
  onSetText: (next: string) => void
  onStop: () => void
  onStartCall?: (element: HTMLButtonElement) => void
  submit: ChatSubmitState
  variant?: ConversationVariant
}

// 专业对话指挥台的展开阈值：超过这个长度、存在附件或聚焦时，长成多行指挥台。陪伴对话空闲保持单行胶囊，靠 field-sizing 自动换行增高。
const COMMAND_LINE_THRESHOLD = 80

const ATTACH_MENU = [
  { Icon: FileText, iconClass: 'text-accent', labelKey: 'addFile', kind: 'file' },
  { Icon: FolderOpen, iconClass: 'text-warning', labelKey: 'addFolder', kind: 'folder' },
  { Icon: ImageIcon, iconClass: 'text-success', labelKey: 'addImage', kind: 'image' },
  { Icon: Video, iconClass: 'text-danger-fg', labelKey: 'addVideo', kind: 'video' }
] as const

export function ConversationInput(props: ConversationInputProps): React.JSX.Element {
  const view = useConversationView()
  const { controller, eligible } = view
  const waitingForSession = !useStore(controller.$historyHydrated)
  const { schedulePendingFlush } = controller

  const {
    onCancelEdit,
    onDrop,
    onPaste,
    cancelRecording,
    startRecording,
    stopRecording,
    onSend,
    onSetText,
    onStop,
    onStartCall,
    submit,
    variant = 'companion'
  } = props

  const {
    canStop,
    editAttachments,
    editMessageId,
    isGenerating,
    isReadOnlySession,
    pending,
    recording,
    uploadingVoice,
    sending,
    stopping,
    text
  } = submit

  const press = useRef<string | number | null>(null)

  const endPress = useCallback(
    (send: boolean) => {
      if (press.current === null) {
        return
      }

      press.current = null

      if (send) {
        stopRecording()
      } else {
        cancelRecording()
      }
    },
    [stopRecording, cancelRecording]
  )

  useEffect(() => {
    const cancel = () => endPress(false)
    window.addEventListener('blur', cancel)

    return () => window.removeEventListener('blur', cancel)
  }, [endPress])

  const quote = useStore(controller.$quote)
  const pendingQuote = useStore(controller.$pendingQuote)
  const quoteStrings = quoteCopy[useStore($locale)]
  const isEditing = editMessageId !== undefined
  const attachments = useActionMenu(!isEditing && eligible && !isReadOnlySession, 'left')

  const [slashDismissed, setSlashDismissed] = useState(false)
  const [highlightIdx, setHighlightIdx] = useState(0)
  const [focused, setFocused] = useState(false)
  const [slashPaletteForced, setSlashPaletteForced] = useState(false)

  const dict = useStrings()
  const slashMeta = useStore($slashCommandMeta)

  // 专业对话输入在编辑或有附件时展开。
  const expanded =
    isEditing || (variant === 'assistant' && (focused || pending.length > 0 || text.length >= COMMAND_LINE_THRESHOLD))

  const editorRef = useRef<HTMLTextAreaElement | null>(null)

  const focusedEditRef = useRef<string | undefined>(undefined)

  // 仅开始编辑消息时聚焦，抽屉关闭或窗口恢复资格不抢走返回焦点。
  useEffect(() => {
    const startedEditing = editMessageId !== undefined && focusedEditRef.current !== editMessageId
    focusedEditRef.current = editMessageId

    if (eligible && startedEditing && editorRef.current && document.activeElement !== editorRef.current) {
      editorRef.current.focus()
      const len = editorRef.current.value.length
      editorRef.current.setSelectionRange(len, len)
    }
  }, [editMessageId, eligible])

  const slashId = useId()
  const query = slashPaletteForced ? '' : slashQuery(text)
  const requested = eligible && focused && !isReadOnlySession && !isEditing && !slashDismissed && query !== null
  const items = requested && slashMeta ? fuzzyFilterCommands(slashMeta, query) : []
  const isOpen = requested && (!slashMeta?.length || items.length > 0)
  const highlighted = Math.min(highlightIdx, items.length - 1)

  useEffect(() => {
    if (requested) {
      void fetchSlashCommandMeta()
    }
  }, [requested])

  const handleSlashSelect = (cmd: SlashCommandMeta): void => {
    const draft = slashPaletteForced && slashQuery(text) === null ? text : ''
    setSlashPaletteForced(false)
    onSetText(`/${cmd.name} ${draft}`)
    editorRef.current?.focus()
    setSlashDismissed(true)
  }

  const showStop = canStop && (isEditing ? sending : !text.trim() && pending.length === 0)

  const sendDisabled =
    waitingForSession ||
    isReadOnlySession ||
    (isEditing && isGenerating && !showStop) ||
    (stopping && !showStop) ||
    (!showStop &&
      (sending ||
        (!isEditing && Boolean(pendingQuote)) ||
        (!text.trim() && pending.length === 0) ||
        (!isEditing && text.trim() === '/') ||
        pending.some(file => file.type === 'video' && file.status !== 'ready')))

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
    if (!eligible) {
      return
    }

    schedulePendingFlush()
    setSlashPaletteForced(false)
    setSlashDismissed(false)
    setHighlightIdx(0)
    onSetText(e.target.value)
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!eligible) {
      return
    }

    if (isEditing && e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      e.stopPropagation()
      onCancelEdit()

      return
    }

    if (e.nativeEvent.isComposing || e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete') {
      schedulePendingFlush()
    }

    if (e.nativeEvent.isComposing) {
      return
    }

    if (isOpen && e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setSlashDismissed(true)
      setSlashPaletteForced(false)

      return
    }

    if (isOpen && slashMeta === null && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void fetchSlashCommandMeta()

      return
    }

    if (isOpen && items.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setHighlightIdx((highlighted + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length)

        return
      }

      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) {
        e.preventDefault()
        handleSlashSelect(items[highlighted])

        return
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()

      if (sendDisabled) {
        return
      }

      onSend()
    }
  }

  const commonEditorProps = {
    disabled: !eligible || waitingForSession || isReadOnlySession || (isEditing && sending),
    onBlur: () => {
      setFocused(false)
      setSlashPaletteForced(false)
    },
    onChange: handleChange,
    onCompositionUpdate: () => schedulePendingFlush(),
    onFocus: () => setFocused(true),
    onKeyDown: handleKeyDown,
    onPaste,
    placeholder: waitingForSession
      ? dict.common.loading
      : variant === 'assistant'
        ? dict.chat.input.assistantPlaceholder
        : dict.chat.inputPlaceholder,
    value: text
  }

  // 编辑器高度由实际折行决定，min-h/max-h 限定起步与上限。
  const editorElement = (
    <textarea
      {...commonEditorProps}
      aria-activedescendant={isOpen && highlighted >= 0 ? `${slashId}-${highlighted}` : undefined}
      aria-autocomplete="list"
      aria-controls={isOpen ? slashId : undefined}
      className={cn(
        'w-full flex-1 resize-none bg-transparent border-0 outline-none text-xs text-strong placeholder:text-faint px-1.5 leading-snug field-sizing-content overflow-y-auto max-h-[7.2em]',
        expanded ? 'py-1.5 min-h-[2.4em]' : 'py-0.5 min-h-[1.5em]'
      )}
      data-conversation-input="true"
      ref={editorRef}
    />
  )

  return (
    <div
      className={cn(
        'flex flex-col gap-2 shrink-0 transition-all',
        variant === 'assistant'
          ? 'border-0 bg-transparent p-0'
          : 'w-full max-w-2xl mx-auto rounded-2xl border border-line-standard bg-surface-card shadow-lg backdrop-blur-xl p-2.5'
      )}
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
        }
      }}
      onDrop={onDrop}
    >
      {isOpen && (
        <SlashCommandPopover
          highlightedIndex={highlighted}
          id={slashId}
          items={items}
          onHighlight={setHighlightIdx}
          onSelect={handleSlashSelect}
          state={slashMeta === null ? 'error' : slashMeta ? 'ready' : 'loading'}
        />
      )}

      {submit.checkSubmission && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 px-1 text-xs text-warning" role="status">
          <span>{dict.chat.input.unconfirmed}</span>
          <button
            className="min-h-6 rounded px-1 font-medium text-accent hover:bg-accent-soft"
            disabled={!eligible}
            onClick={() => void controller.recoverUnconfirmedSubmission()}
            type="button"
          >
            {dict.chat.input.checkSubmission}
          </button>
        </div>
      )}
      {!isEditing && pendingQuote && <LoadingQuote copy={quoteStrings} onRemove={controller.clearQuote} />}
      {!isEditing && quote && <ChatQuoteStrip onRemove={controller.clearQuote} quote={quote} />}
      {isReadOnlySession && <p className="text-center text-[10px] text-faint">{dict.chat.input.readOnlyHint}</p>}

      {pending.length > 0 && (
        <div className="space-y-1 px-1">
          {pending.length > 1 && (
            <p className="text-[11px] text-muted tabular-nums" role="status">
              {dict.chat.attachment.count(pending.length)}
            </p>
          )}
          <div className="max-h-[clamp(3.125rem,22vh,9.875rem)] space-y-1 overflow-y-auto overscroll-contain">
            {pending.map((item, index) => (
              <PendingAttachmentView
                key={index}
                onRemove={() => controller.$pending.set(controller.$pending.get().filter(file => file !== item))}
                onRetry={() => void retryVideo(view, item)}
                pending={item}
                sending={sending}
              />
            ))}
          </div>
        </div>
      )}

      {editAttachments?.length ? (
        <div className="max-h-[min(24vh,10rem)] overflow-y-auto px-1">
          <EditRetainedAttachments attachments={editAttachments} />
        </div>
      ) : null}

      <div
        className={cn(
          'relative flex w-full items-center px-3 transition has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[var(--ui-focus-line)]',
          variant === 'companion'
            ? cn(
                'border border-line-hairline bg-fill-faint focus-within:border-accent focus-within:bg-fill-hover/40 shadow-none',
                expanded ? 'rounded-2xl min-h-[3.6em] py-1.5' : 'rounded-xl min-h-[2.6em] py-1'
              )
            : cn(
                'rounded-2xl border border-line-standard bg-surface-card/80 backdrop-blur-xl focus-within:border-accent-line focus-within:bg-surface-card shadow-[inset_0_1px_1px_rgba(255,255,255,0.45)]',
                expanded ? 'min-h-[3.6em] py-1.5' : 'min-h-[2.6em] py-1'
              )
        )}
      >
        {editorElement}
      </div>

      <div className="flex items-center justify-between gap-1.5">
        {isEditing && (
          <span className="min-w-0 text-[11px] text-muted" title={dict.chat.edit.hint}>
            {dict.chat.edit.label}
          </span>
        )}
        <div className={cn('flex items-center gap-1.5', isEditing && 'hidden')}>
          <div className="relative shrink-0" ref={attachments.rootRef}>
            <button
              {...attachments.trigger}
              aria-label={dict.chat.input.addAttachment}
              className={cn(
                'inline-flex size-7 items-center justify-center rounded-full border border-line-hairline bg-fill-faint text-muted transition hover:border-line-standard hover:bg-fill-hover hover:text-strong disabled:pointer-events-none disabled:opacity-40',
                attachments.open && 'border-line-strong bg-fill-hover text-strong'
              )}
              disabled={!eligible || isReadOnlySession}
              onClick={() => {
                setSlashDismissed(true)
                attachments.trigger.onClick()
              }}
              title={dict.chat.input.addAttachment}
              type="button"
            >
              <Plus className="size-4" />
            </button>

            {attachments.open && (
              <div
                className="fixed inset-auto m-0 flex w-36 overflow-y-auto overscroll-contain flex-col gap-0.5 rounded-xl border border-line-standard bg-surface-card p-1 shadow-2xl backdrop-blur-md animate-in fade-in zoom-in-95 duration-150"
                {...attachments.menu}
                aria-label={dict.chat.input.addAttachment}
              >
                {ATTACH_MENU.map(({ Icon, iconClass, labelKey, kind }) => (
                  <button
                    className="flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs text-body transition hover:bg-fill-hover hover:text-strong text-left"
                    key={labelKey}
                    onClick={() => {
                      attachments.close()
                      void pickAttachment(kind, view)
                    }}
                    role="menuitem"
                    tabIndex={-1}
                    type="button"
                  >
                    <Icon className={cn('size-3.5', iconClass)} />
                    <span>{dict.chat.input[labelKey]}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="relative shrink-0">
            <button
              aria-controls={isOpen ? slashId : undefined}
              aria-expanded={isOpen}
              aria-label={dict.chat.input.slashShortcut}
              className={cn(
                'inline-flex size-7 items-center justify-center rounded-full border border-line-hairline bg-fill-faint text-muted transition hover:border-accent-line/60 hover:bg-accent-soft hover:text-accent disabled:pointer-events-none disabled:opacity-40',
                isOpen && 'border-accent-line bg-accent-soft text-accent'
              )}
              disabled={!eligible || isReadOnlySession || waitingForSession}
              onClick={() => {
                if (attachments.open) {
                  attachments.close()
                }

                if (isOpen) {
                  setSlashPaletteForced(false)
                  setSlashDismissed(true)

                  return
                }

                setSlashPaletteForced(true)
                setHighlightIdx(0)
                setSlashDismissed(false)

                if (!text.trim()) {
                  onSetText('/')
                }

                editorRef.current?.focus()
              }}
              onMouseDown={event => event.preventDefault()}
              title={dict.chat.input.slashShortcutHint}
              type="button"
            >
              <Slash className="size-4" />
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isEditing && (
            <button
              aria-label={dict.chat.edit.cancel}
              className="inline-flex size-7 items-center justify-center rounded-full text-muted transition hover:bg-fill-hover hover:text-strong disabled:opacity-40"
              disabled={sending}
              onClick={onCancelEdit}
              title={dict.chat.edit.cancel}
              type="button"
            >
              <X className="size-4" />
            </button>
          )}
          {variant === 'companion' && onStartCall && (
            <button
              aria-label={dict.chat.input.startRealtimeCall}
              className="inline-flex size-7 items-center justify-center rounded-full border border-line-standard text-muted transition hover:bg-fill-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-40"
              disabled={!eligible || isReadOnlySession || recording || isGenerating || isEditing || sending}
              onClick={event => onStartCall(event.currentTarget)}
              title={dict.chat.input.startRealtimeCall}
              type="button"
            >
              <Phone className="size-3.5" />
            </button>
          )}
          <button
            aria-busy={uploadingVoice || undefined}
            aria-label={recording ? dict.chat.input.releaseToSendVoice : dict.chat.input.pressToRecordVoice}
            aria-pressed={recording}
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-full border border-line-hairline bg-fill-faint text-muted transition hover:border-line-standard hover:bg-fill-hover hover:text-strong disabled:pointer-events-none disabled:opacity-40',
              isEditing && 'hidden',
              recording && 'border-rose-400/70 bg-danger-bg text-danger-fg'
            )}
            disabled={!eligible || isReadOnlySession || uploadingVoice || (!recording && Boolean(pendingQuote))}
            onBlur={() => endPress(false)}
            onKeyDown={event => {
              if (event.key === 'Escape' && press.current !== null) {
                event.stopPropagation()
                event.preventDefault()
                endPress(false)
              } else if (event.key === ' ' || event.key === 'Enter') {
                event.preventDefault()

                if (!event.repeat && press.current === null) {
                  press.current = event.key
                  startRecording()
                }
              }
            }}
            onKeyUp={event => {
              if (press.current === event.key) {
                endPress(true)
              }
            }}
            onLostPointerCapture={event => {
              if (press.current === event.pointerId) {
                endPress(false)
              }
            }}
            onPointerCancel={event => {
              if (press.current === event.pointerId) {
                endPress(false)
              }
            }}
            onPointerDown={event => {
              if (!event.isPrimary || event.button !== 0 || press.current !== null) {
                return
              }

              event.currentTarget.setPointerCapture(event.pointerId)
              press.current = event.pointerId
              startRecording()
            }}
            onPointerUp={event => {
              if (press.current === event.pointerId) {
                endPress(true)
              }
            }}
            title={
              uploadingVoice
                ? dict.chat.attachment.uploading
                : recording
                  ? dict.chat.input.releaseToSendVoice
                  : dict.chat.input.pressToRecordVoice
            }
            type="button"
          >
            <Mic className="size-3.5" />
          </button>

          {stopping ? (
            <span className="text-xs text-muted" role="status">
              {dict.chat.input.stopPending}
            </span>
          ) : null}
          <button
            aria-label={
              showStop && stopping
                ? dict.chat.input.stopPending
                : showStop
                  ? dict.chat.input.stopGenerating
                  : isEditing
                    ? dict.chat.edit.send
                    : dict.chat.input.sendMessage
            }
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-xl transition disabled:pointer-events-none disabled:opacity-30',
              showStop
                ? 'bg-rose-500/90 hover:bg-rose-600 text-white shadow-xs'
                : 'bg-blue-600 hover:bg-blue-500 text-white shadow-[0_0_12px_rgba(37,99,235,0.6)]'
            )}
            disabled={sendDisabled}
            onClick={() => (showStop ? onStop() : onSend())}
            title={
              showStop && stopping
                ? dict.chat.input.stopPending
                : showStop
                  ? dict.chat.input.stopGenerating
                  : isEditing
                    ? dict.chat.edit.send
                    : dict.chat.input.sendMessageShortcut
            }
            type="button"
          >
            {showStop ? <SquareFilled className="size-3" /> : <Send className="size-3.5 -rotate-12" />}
          </button>
        </div>
      </div>
    </div>
  )
}
