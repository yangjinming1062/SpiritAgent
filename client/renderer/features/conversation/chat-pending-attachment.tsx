import { openMediaViewer, useResolvedMediaSrc } from '@/features/media'
import { FileText, FolderOpen, Video, X } from '@/shared/lib/icons'
import { cn } from '@/shared/lib/utils'
import { useStrings } from '@/shared/strings'
import type { PendingAttachment } from '@client-shared/ipc/ui-state'
import type { ChatAttachment } from '@protocol'

import { basename } from './chat-path'
import { useConversationView } from './conversation-view'

function PendingImageThumb({
  alt,
  path,
  localFile = false
}: {
  alt?: string
  path: string
  localFile?: boolean
}): React.JSX.Element {
  const { viewId } = useConversationView()
  const dict = useStrings()
  const media = useResolvedMediaSrc({ type: 'image', url: path }, localFile)

  return (
    <button
      className="block size-10 shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-line-standard bg-fill-trough p-0 transition hover:border-line-strong"
      disabled={media.status === 'loading'}
      onClick={
        media.status === 'failed'
          ? media.onRetry
          : () => media.src && openMediaViewer({ type: 'image', url: localFile ? media.src : path }, viewId)
      }
      type="button"
    >
      {media.status === 'ready' ? (
        <img
          alt={alt ?? dict.chat.attachment.pendingImageAlt}
          className="block h-full w-full object-contain"
          onError={media.onError}
          src={media.src}
        />
      ) : (
        <span className="flex h-full w-full items-center justify-center px-1 text-center text-[10px] text-faint">
          {media.status === 'failed' ? dict.chat.attachment.retry : dict.chat.attachment.loading}
        </span>
      )}
    </button>
  )
}

interface AttachmentChipProps {
  children: React.ReactNode
  onRemove: () => void
  removeLabel: string
  sending: boolean
}

function AttachmentChipShell({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex items-center gap-2 rounded-lg bg-fill-faint border border-line-hairline px-2.5 py-1 text-xs text-body">
      {children}
    </div>
  )
}

function AttachmentChip({ children, onRemove, removeLabel, sending }: AttachmentChipProps): React.JSX.Element {
  return (
    <AttachmentChipShell>
      {children}
      {!sending && (
        <button
          aria-label={removeLabel}
          className="shrink-0 rounded-md p-1.5 text-muted transition hover:bg-fill-hover hover:text-strong"
          onClick={onRemove}
          type="button"
        >
          <X className="size-3.5" />
        </button>
      )}
    </AttachmentChipShell>
  )
}

// 编辑消息时原附件由服务端随修订消息保留，这里只读展示、不提供增删。
export function EditRetainedAttachments({ attachments }: { attachments: ChatAttachment[] }): React.JSX.Element {
  const dict = useStrings()

  return (
    <div className="flex flex-col gap-1">
      {attachments.map((item, i) =>
        item.type === 'image' ? (
          <AttachmentChipShell key={i}>
            <PendingImageThumb alt={dict.chat.edit.retainedImage} path={item.url} />
            <span className="truncate text-[11px] text-body">{dict.chat.edit.retainedImage}</span>
          </AttachmentChipShell>
        ) : (
          <AttachmentChipShell key={i}>
            <Video className="size-3.5 shrink-0 text-danger-fg" />
            <span className="truncate text-[11px] text-body">{dict.chat.edit.retainedVideo}</span>
          </AttachmentChipShell>
        )
      )}
    </div>
  )
}

interface PendingAttachmentViewProps {
  onRemove: () => void
  onRetry: () => void
  pending: PendingAttachment
  sending: boolean
}

export function PendingAttachmentView({
  onRemove,
  onRetry,
  pending,
  sending
}: PendingAttachmentViewProps): React.JSX.Element {
  const dict = useStrings()

  if (pending.type === 'image') {
    return (
      <AttachmentChip onRemove={onRemove} removeLabel={dict.chat.attachment.removeImage} sending={sending}>
        <PendingImageThumb
          alt={pending.fileName}
          localFile={!/^(?:https?:|data:)/.test(pending.value)}
          path={pending.value}
        />
        <span className="truncate flex-1 text-[11px] text-body">
          {sending ? dict.chat.attachment.sendingImage : pending.fileName || dict.chat.attachment.addedImage}
        </span>
      </AttachmentChip>
    )
  }

  if (pending.type === 'video') {
    return (
      <AttachmentChip onRemove={onRemove} removeLabel={dict.chat.attachment.removeVideo} sending={sending}>
        <Video className="size-3.5 shrink-0 text-danger-fg" />
        <span className="max-w-40 shrink truncate text-[11px] text-body" title={pending.path}>
          {basename(pending.path)}
        </span>
        {pending.status === 'uploading' && (
          <span className="text-[10px] text-faint">{dict.chat.attachment.uploading}</span>
        )}
        {pending.status === 'ready' && <span className="text-[10px] text-success">{dict.chat.attachment.ready}</span>}
        {pending.status === 'error' && (
          <>
            <span className="min-w-0 flex-1 truncate text-[10px] text-warning" title={pending.error}>
              {pending.error}
            </span>
            {!sending && (
              <button
                className="shrink-0 rounded-md px-1.5 py-0.5 text-[10px] text-muted transition hover:bg-fill-hover hover:text-strong"
                onClick={onRetry}
                type="button"
              >
                {dict.chat.attachment.retry}
              </button>
            )}
          </>
        )}
      </AttachmentChip>
    )
  }

  const folder = pending.type === 'folder'
  const Icon = folder ? FolderOpen : FileText

  return (
    <AttachmentChip
      onRemove={onRemove}
      removeLabel={folder ? dict.chat.attachment.removeFolder : dict.chat.attachment.removeFile}
      sending={sending}
    >
      <Icon className={cn('size-3.5 shrink-0', folder ? 'text-warning' : 'text-accent')} />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-[11px] font-medium text-strong" title={pending.path}>
          {basename(pending.path)}
        </span>
      </div>
      <span className="rounded bg-fill-hover px-1 py-0.5 text-[9px] text-faint">
        {folder ? dict.chat.attachment.folderBadge : dict.chat.attachment.fileBadge}
      </span>
    </AttachmentChip>
  )
}
