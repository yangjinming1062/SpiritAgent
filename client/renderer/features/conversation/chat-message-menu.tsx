import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'

import { captureAuthScope } from '@/shared/lib/authed-api'
import { ArrowBackUp, Copy, GitFork, Pencil } from '@/shared/lib/icons'
import { registerStorageClearHandler } from '@/shared/lib/storage'
import { fileApi } from '@/shared/platform/desktop'
import { notifyError } from '@/shared/store/notifications'
import { useStrings } from '@/shared/strings'
import { confirmAction } from '@/ui'

import type { ChatMessageBody, ChatMessageListItem } from './chat-runtime-types'
import { useConversationView } from './conversation-view'
import { MessageContextMenu, type MessageContextMenuItem } from './message-context-menu'
import { forkConversation, undoToMessage } from './sessions/actions'

const busy = { fork: atom<string | null>(null), undo: atom<string | null>(null) }

registerStorageClearHandler(() => {
  busy.fork.set(null)
  busy.undo.set(null)
})

// 菜单打开时才订阅会话操作资格，等待确认期间仍须复核用户和回合。
export function ChatMessageMenu({
  id,
  message,
  body,
  quote,
  selection,
  text,
  position,
  onClose
}: {
  id: string
  message: ChatMessageListItem
  body: ChatMessageBody
  quote?: MessageContextMenuItem
  selection: string
  text: string
  position: { x: number; y: number }
  onClose: (restoreFocus?: boolean) => void
}) {
  const { controller } = useConversationView()
  const t = useStrings().chat
  const fork = useStore(busy.fork)
  const undo = useStore(busy.undo)
  const running = useStore(controller.$chatTurnInFlight)
  const editing = useStore(controller.$chatEditDraft)
  const readOnly = useStore(controller.$chatSessionReadOnly)
  const kind = useStore(controller.$chatSessionKind)
  const pending = useStore(controller.$pendingPromptBatch)
  const source = message.backendMessageId
  const items: MessageContextMenuItem[] = quote ? [quote] : []

  const copy = (value: string) =>
    void fileApi()
      .writeClipboard(value)
      .catch(error => notifyError(error, t.copy.failed))

  if (selection) {
    items.push({ icon: Copy, label: t.contextMenu.copySelection, onSelect: () => copy(selection) })
  }

  if (text && !body.streaming) {
    items.push({ icon: Copy, label: t.copy.label, onSelect: () => copy(text) })
  }

  async function run(action: 'fork' | 'undo'): Promise<void> {
    const current = captureAuthScope()
    const session = controller.$chatSessionId.get()
    const inFlight = busy[action]

    if (!current || !session || !source || inFlight.get()) {
      return
    }

    if (
      action === 'undo' &&
      !(await confirmAction({
        confirmLabel: t.undo.confirmLabel,
        description: t.undo.confirmDescription,
        title: t.undo.confirmTitle
      }))
    ) {
      return
    }

    if (
      !current() ||
      inFlight.get() ||
      !controller.isCurrent() ||
      controller.$chatSessionId.get() !== session ||
      controller.$chatTurnInFlight.get() ||
      controller.$chatSessionReadOnly.get() ||
      controller.$chatEditDraft.get() ||
      controller.$chatMessageBodies.read(message.id) !== body
    ) {
      return
    }

    inFlight.set(message.id)

    try {
      await (action === 'fork' ? forkConversation : undoToMessage)(session, source)
    } catch (error) {
      if (current()) {
        notifyError(error, t[action].failed)
      }
    } finally {
      if (inFlight.get() === message.id) {
        inFlight.set(null)
      }
    }
  }

  if (
    source &&
    !readOnly &&
    !editing &&
    !running &&
    !body.streaming &&
    !body.error &&
    !body.cancelled &&
    !body.toolName
  ) {
    if (message.role === 'user' && !message.subtype && !pending.length) {
      items.push({ icon: Pencil, label: t.edit.label, onSelect: () => controller.startEditingMessage(message.id) })
    }

    if (message.role === 'user' && kind === 'standard') {
      items.push({
        icon: ArrowBackUp,
        disabled: Boolean(undo),
        label: undo === message.id ? t.undo.inFlight : undo ? t.undo.otherBusy : t.undo.label,
        onSelect: () => void run('undo')
      })
    }

    items.push({
      icon: GitFork,
      disabled: Boolean(fork),
      label: fork === message.id ? t.fork.inFlight : fork ? t.fork.otherBusy : t.fork.label,
      onSelect: () => void run('fork')
    })
  }

  return items.length ? (
    <MessageContextMenu id={id} items={items} label={t.contextMenu.label} onClose={onClose} position={position} />
  ) : null
}
