import {
  $appNavigationRevision,
  applyAppNavigation,
  getAppNavigation,
  readAppNavigationHash
} from '@/app/navigation/app-navigation'
import { companionEditorsUiHandoff } from '@/features/companion'
import {
  $chatSessionId,
  $conversationInputBusy,
  conversationUiHandoff,
  restoreConversationSelection,
  setChatSession
} from '@/features/conversation'
import { actionsUiHandoff } from '@/features/creation/actions'
import { sceneUiHandoff } from '@/features/creation/environment'
import { visualsUiHandoff } from '@/features/creation/visuals'
import { appearanceUiHandoff, wardrobeDesignUiHandoff } from '@/features/creation/wardrobe'
import { diaryUiHandoff, lifeUiHandoff } from '@/features/life'
import { log } from '@/shared/lib/log'
import { shellApi } from '@/shared/platform/desktop'
import { $auth, currentAuthSessionId } from '@/shared/store/auth'
import { $notifications, notify } from '@/shared/store/notifications'
import { $surfaceRole } from '@/shared/store/surfaces'
import { $uiStateError, $uiStateReady, $uiStateRetry } from '@/shared/store/ui-state'
import { getStrings } from '@/shared/strings'
import type { PendingAttachment } from '@client-shared/ipc/ui-state'
import { type MainUiStateData, type MainUiStateSnapshot, type UiStateReply, type UiStateRequest } from '@ipc/contracts'
import { awaitLocalIpc, errorMessage, retryLocalIpc } from '@runtime'

const UI_STATE_HANDOFFS = [
  conversationUiHandoff,
  lifeUiHandoff,
  diaryUiHandoff,
  visualsUiHandoff,
  actionsUiHandoff,
  appearanceUiHandoff,
  sceneUiHandoff,
  wardrobeDesignUiHandoff,
  companionEditorsUiHandoff
] as const

export function installAppUiStateSync(): () => void {
  const mainView = $surfaceRole.get() !== 'sprite'
  const bridge = shellApi().uiState
  let initialTarget = readAppNavigationHash()
  let disposed = false
  let authSessionId: string | null = null
  let appliedRevision = -1
  let generation = 0
  let saveSequence = 0
  let ownershipRevision = 0
  let lastFiles = new WeakMap<PendingAttachment[], { sessionId: string | null; revision: number }>()
  let loading: Promise<void> = Promise.resolve()
  let responding: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  const pendingRequests: UiStateRequest[] = []

  function data(): MainUiStateData {
    return {
      navigation: getAppNavigation(),
      life: lifeUiHandoff.capture(),
      diary: diaryUiHandoff.capture(),
      conversation: conversationUiHandoff.capture(),
      visuals: visualsUiHandoff.capture(),
      actions: actionsUiHandoff.capture(),
      appearance: appearanceUiHandoff.capture(),
      scene: sceneUiHandoff.capture(),
      wardrobeDesign: wardrobeDesignUiHandoff.capture(),
      companionEditors: companionEditorsUiHandoff.capture()
    }
  }

  function isLive(identity: string): boolean {
    return !disposed && currentAuthSessionId() === identity
  }

  function assertLive(identity: string, token: number): void {
    if (!isLive(identity) || token !== generation) {
      throw new Error('界面交接账户或恢复请求已变化。')
    }
  }

  function fail(error: unknown, identity: string, token: number): void {
    if (isLive(identity) && token === generation) {
      $uiStateReady.set(false)
      $uiStateError.set(errorMessage(error))
      log.warn('ui-state', 'snapshot restore failed', error)
    }
  }

  async function apply(
    snapshot: MainUiStateSnapshot,
    identity: string,
    token: number,
    explicitTarget?: MainUiStateSnapshot['navigation'],
    selectedSessionId = snapshot.conversation.selectedSessionId
  ): Promise<void> {
    assertLive(identity, token)
    const auth = $auth.get()

    if (
      auth.kind !== 'authenticated' ||
      snapshot.accountId !== auth.snapshot.accountId ||
      snapshot.authSessionId !== identity ||
      snapshot.revision < appliedRevision
    ) {
      throw new Error('界面状态所属账户或版本已失效。')
    }

    conversationUiHandoff.apply(snapshot.conversation)
    diaryUiHandoff.apply(snapshot.diary)
    visualsUiHandoff.apply(snapshot.visuals)
    actionsUiHandoff.apply(snapshot.actions)
    appearanceUiHandoff.apply(snapshot.appearance)
    sceneUiHandoff.apply(snapshot.scene)
    wardrobeDesignUiHandoff.apply(snapshot.wardrobeDesign)
    companionEditorsUiHandoff.apply(snapshot.companionEditors)

    if (selectedSessionId) {
      await restoreConversationSelection(selectedSessionId)
    } else {
      setChatSession(null)
    }

    assertLive(identity, token)
    const navigation = applyAppNavigation(explicitTarget ?? snapshot.navigation)
    const restoredNavigation = explicitTarget ? undefined : $appNavigationRevision.get()
    await navigation
    assertLive(identity, token)
    lifeUiHandoff.apply(snapshot.life, restoredNavigation)
    appliedRevision = snapshot.revision
  }

  async function save(authSessionId: string) {
    const state = data()

    const drafts = state.conversation.drafts.map(draft => {
      const saved = lastFiles.get(draft.pending)

      return saved?.sessionId === draft.sessionId ? { ...draft, pending: saved.revision } : draft
    })

    // 未收到回执前一律发完整附件。迟到的回执只能写入它自己那一轮的索引。
    lastFiles = new WeakMap()
    const files = lastFiles
    const revision = await bridge.update({ ...state, conversation: { ...state.conversation, drafts }, authSessionId })

    if (!Number.isSafeInteger(revision) || revision <= 0) {
      throw new Error('界面保存回执无效。')
    }

    for (const { sessionId, pending } of state.conversation.drafts) {
      if (pending.length) {
        files.set(pending, { sessionId, revision })
      }
    }
  }

  function warn(error: unknown, message: string, retry: () => void): void {
    log.warn('ui-state', error)

    if (!$notifications.get().some(item => item.message === message)) {
      notify({ kind: 'warning', message, action: { label: getStrings().common.retry, onClick: retry } })
    }
  }

  function cancelPublish(): void {
    clearTimeout(timer)
    saveSequence++
    lastFiles = new WeakMap()
  }

  function schedulePublish(): void {
    clearTimeout(timer)
    const identity = authSessionId

    if (!mainView || !$uiStateReady.get() || !identity) {
      return
    }

    const sequence = ++saveSequence
    const current = () => sequence === saveSequence && isLive(identity) && $uiStateReady.get()
    timer = setTimeout(() => {
      void retryLocalIpc(() => save(identity), current).catch(error => {
        if (current()) {
          warn(error, getStrings().common.pageSaveFailed, schedulePublish)
        }
      })
    }, 200)
  }

  function publishBusy(): void {
    const identity = authSessionId

    if (!identity) {
      return
    }

    const token = generation
    const state = $conversationInputBusy.get()
    const current = () => isLive(identity) && generation === token && state === $conversationInputBusy.get()
    void retryLocalIpc(() => bridge.inputBusy(identity, state), current).catch(error => {
      if (current()) {
        warn(error, getStrings().common.inputSyncFailed, publishBusy)
      }
    })
  }

  function ownerChanged({ authSessionId: identity, owned }: { authSessionId: string; owned: boolean }): void {
    if (!mainView || !isLive(identity)) {
      return
    }

    ownershipRevision++
    cancelPublish()

    if (owned) {
      initialTarget = null
      $uiStateError.set(null)
    }

    $uiStateReady.set(owned)
    schedulePublish()
  }

  function initialize(): void {
    const identity = authSessionId
    const token = ++generation
    cancelPublish()
    $uiStateReady.set(false)
    $uiStateError.set(null)

    if (!identity) {
      return
    }

    publishBusy()
    loading = (async () => {
      if (mainView) {
        const snapshot = await awaitLocalIpc(bridge.get(identity))
        assertLive(identity, token)
        const explicitTarget = initialTarget

        const explicitSession = explicitTarget?.focus.page === 'chat' ? explicitTarget.focus.sessionId : undefined

        if (snapshot) {
          await apply(
            snapshot,
            identity,
            token,
            explicitTarget ?? undefined,
            explicitSession ?? snapshot.conversation.selectedSessionId
          )
        } else if (explicitTarget) {
          if (explicitSession) {
            await restoreConversationSelection(explicitSession)
          }

          assertLive(identity, token)
          await applyAppNavigation(explicitTarget)
        }

        assertLive(identity, token)
        const before = ownershipRevision
        const ready = await awaitLocalIpc(bridge.ready(identity, snapshot?.revision ?? 0))
        assertLive(identity, token)

        if (before === ownershipRevision) {
          if (!ready) {
            throw new Error('当前界面尚未取得状态交接资格，请重试。')
          }

          ownerChanged({ authSessionId: identity, owned: true })
        }

        return
      }

      assertLive(identity, token)
      $uiStateReady.set(true)
    })().catch(error => fail(error, identity, token))
  }

  function authChanged(): void {
    const identity = currentAuthSessionId()

    if (authSessionId !== identity) {
      if (authSessionId) {
        initialTarget = null
      }

      authSessionId = identity
      appliedRevision = -1
      initialize()
    }

    if (identity || $auth.get().kind === 'unauthenticated') {
      pendingRequests.splice(0).forEach(enqueue)
    }
  }

  async function respond(request: UiStateRequest): Promise<void> {
    let awaited: Promise<void>

    do {
      awaited = loading
      await awaited
    } while (!disposed && awaited !== loading)

    const auth = $auth.get()

    if (!mainView || disposed) {
      return
    }

    if (auth.kind === 'pending' || auth.kind === 'switching') {
      pendingRequests.push(request)

      return
    }

    const { kind, requestId, authSessionId: identity } = request
    const token = generation
    let reply: UiStateReply

    try {
      assertLive(identity, token)
      cancelPublish()

      if (kind === 'capture') {
        if (!$uiStateReady.get()) {
          throw new Error($uiStateError.get() ?? '界面状态尚未恢复。')
        }

        reply = { kind, requestId, authSessionId: identity, data: data(), inputBusy: $conversationInputBusy.get() }
      } else {
        $uiStateReady.set(false)
        $uiStateError.set(null)

        if (request.snapshot) {
          await apply(request.snapshot, identity, token)
        }

        reply = { kind, requestId, authSessionId: identity }
      }
    } catch (error) {
      if (kind === 'restore') {
        fail(error, identity, token)
      }

      reply = { kind, requestId, authSessionId: identity, error: errorMessage(error) }
    }

    await retryLocalIpc(
      () => bridge.reply(reply),
      () => !disposed
    )
  }

  function enqueue(request: UiStateRequest): void {
    responding = responding.then(() => respond(request)).catch(error => log.warn('ui-state', 'handoff failed', error))
  }

  const stop = [
    $auth.listen(authChanged),
    $uiStateRetry.listen(initialize),
    $conversationInputBusy.listen(publishBusy),
    $appNavigationRevision.listen(schedulePublish),
    $chatSessionId.listen(schedulePublish),
    ...UI_STATE_HANDOFFS.map(handoff => handoff.revision.listen(schedulePublish)),
    bridge.onRequest(enqueue),
    bridge.onOwnerChanged(ownerChanged)
  ]

  authChanged()

  return () => {
    disposed = true
    generation++
    cancelPublish()
    pendingRequests.length = 0
    stop.forEach(dispose => dispose())
  }
}
