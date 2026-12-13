import { $chatSessionId, $companionSessionId, setChatSession } from '../chat-store'
import { $returnedDrafts } from '../conversation-state'
import { forgetConversationDraft } from '../conversation-view'
import { pendingMessages } from '../pending-messages'
import { forgetSessionHistory } from '../session-history-cache'
import { removeVoicePlayback } from '../voice-playback'

import { refreshSessionLists } from './list'
import { openMainSession } from './selection'
import { $sessionNavigationError, sessionLists } from './state'

export function onSessionListChanged({ session_id: id, deleted }: { session_id?: string; deleted?: boolean }): void {
  if (deleted && id) {
    forgetSessionHistory(id)
    forgetConversationDraft(id)
    $returnedDrafts.setKey(id, undefined)
    removeVoicePlayback(id)
    const pending = pendingMessages.get()

    if (pending.some(item => item.sessionId === id)) {
      pendingMessages.set(pending.filter(item => item.sessionId !== id))
    }

    for (const { rows } of Object.values(sessionLists)) {
      rows.set(rows.get().filter(row => row.id !== id))
    }

    if ($sessionNavigationError.get()?.sessionId === id) {
      $sessionNavigationError.set(null)
    }

    if ($chatSessionId.get() === id) {
      const main = $companionSessionId.get()
      setChatSession(main === id ? null : main)
      void openMainSession()
    }
  }

  void refreshSessionLists()
}
