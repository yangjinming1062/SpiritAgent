import { captureAuthScope } from '@/shared/lib/authed-api'
import { requestResource } from '@/shared/lib/resource-request'
import type { SlashCommandMeta } from '@/shared/lib/slash-commands'
import { notify } from '@/shared/store/notifications'
import { getStrings } from '@/shared/strings'
import { confirmAction } from '@/ui'
import { errorMessage } from '@runtime'

import { ApiError } from '../../../../shared/errors'
import { validCommand } from '../../../../shared/message-content'

import { beginConversationInputActivity } from './conversation-input-busy'
import type { ConversationViewController } from './conversation-view'
import { applyHistoryChange } from './session-history-cache'

function slashErrorToMessage(err: unknown): string {
  const dict = getStrings().chat.slash

  if (err instanceof ApiError) {
    if (err.code === 'confirmation_required') {
      return dict.confirmRequired
    }

    if (err.code === 'turn_busy') {
      return dict.busyStop
    }

    const details = err.business.details

    if (typeof details === 'object' && details !== null && 'suggestions' in details) {
      const suggestions = details.suggestions

      if (Array.isArray(suggestions) && suggestions.every(item => typeof item === 'string') && suggestions.length) {
        return dict.unknownWithSuggestions(suggestions)
      }
    }
  }

  return errorMessage(err) || dict.genericFailed
}

export async function executeSlashCommand(
  cmd: SlashCommandMeta,
  args: string[],
  controller: ConversationViewController,
  eligible: () => boolean
) {
  const current = captureAuthScope()
  const t = getStrings().chat.slash
  const { $text, $sending } = controller
  const input = $text.get()

  if (!current || $sending.get()) {
    return
  }

  if (
    cmd.requires_confirmation &&
    !(await confirmAction({
      confirmLabel: t.confirmLabel,
      description: t.confirmDescription,
      title: t.confirmTitle(cmd.name)
    }))
  ) {
    return
  }

  if (
    !current() ||
    !eligible() ||
    !controller.isCurrent() ||
    $sending.get() ||
    $text.get() !== input ||
    controller.$pending.get().length
  ) {
    return
  }

  $sending.set(true)
  const finish = beginConversationInputActivity('submitting')

  try {
    const id = controller.requireSessionId()

    const before = controller.historyRevision()

    const response = await requestResource('sessions.command', {
      path: { session_id: id },
      body: { args, command: cmd.name, confirmed: cmd.requires_confirmation }
    })

    if (!current()) {
      return
    }

    if (response?.command !== cmd.name || !validCommand(response, id)) {
      throw new Error(t.genericFailed)
    }

    const { status, hydrate, payload, message } = response.result

    if (status === 'error') {
      throw new Error(message || t.genericFailed)
    }

    if (hydrate && payload && 'messages' in payload) {
      if (controller.historyRevision() === before) {
        applyHistoryChange(controller, payload)
      }
    } else if (controller.isCurrent()) {
      controller.pushStatusPill('status_command_result', message)
    }

    if ($text.get() === input) {
      $text.set('')
    }
  } catch (error) {
    if (current()) {
      notify({ kind: 'error', message: slashErrorToMessage(error) })
    }
  } finally {
    finish()
    $sending.set(false)
  }
}
