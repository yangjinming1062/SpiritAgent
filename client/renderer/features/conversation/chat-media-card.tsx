import { InlineMedia, openMediaViewer } from '@/features/media'
import type { ChatMediaItem } from '@protocol'

import { useConversationView } from './conversation-view'

export function ChatMediaCard({ item }: { item: ChatMediaItem }): React.JSX.Element {
  const { viewId } = useConversationView()

  return (
    <InlineMedia
      alt=""
      audioUrl={item.audio_url ?? null}
      key={`${item.url}:${item.audio_url}`}
      mediaType={item.type}
      onOpen={position => openMediaViewer(item, viewId, position)}
      url={item.url}
    />
  )
}
