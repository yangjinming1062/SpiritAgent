import { randomUUID } from 'node:crypto'

import type { BrowserWindow, IpcMain, WebContents } from 'electron'

import {
  type AppNavigationTarget,
  IPC,
  isActionsUiSnapshot,
  isAppearanceUiSnapshot,
  isCompanionEditorUiSnapshot,
  isDiaryUiSnapshot,
  isSceneUiSnapshot,
  isVisualsUiSnapshot,
  isWardrobeDesignUiSnapshot,
  type MainUiStateData,
  type MainUiStateSnapshot,
  type MainUiStateUpdate,
  normalizeAppNavigation,
  type UiInputBusyState,
  type UiStateReply,
  type UiStateRequest
} from '@ipc/contracts'

import { isMessageQuote } from '../../../shared/chat-quote-data'
import { isLifeReaderState } from '../../../shared/life-reader-state'

interface UiStateOptions {
  accountId: () => string | null
  authIdentity: () => string | null
  isViewSender: (sender: WebContents) => boolean
  isInputSender: (sender: WebContents) => boolean
  isActiveSender: (sender: WebContents) => boolean
  onBusyChanged: () => void
  log: (message: string) => void
}

interface WaitingReply {
  sender: WebContents
  authSessionId: string
  request: UiStateRequest
  resolve: () => void
  reject: (error: Error) => void
}

function stateData(raw: MainUiStateData): MainUiStateData {
  if (!isLifeReaderState(raw?.life)) {
    throw new Error('生活页状态无效。')
  }

  if (!isDiaryUiSnapshot(raw?.diary)) {
    throw new Error('日记页状态无效。')
  }

  const conversation = raw?.conversation

  if (
    !conversation ||
    !(conversation.selectedSessionId === null || typeof conversation.selectedSessionId === 'string') ||
    !Array.isArray(conversation.drafts) ||
    !conversation.drafts.every(
      draft =>
        draft &&
        (draft.sessionId === null || typeof draft.sessionId === 'string') &&
        typeof draft.text === 'string' &&
        (draft.quote == null || isMessageQuote(draft.quote)) &&
        Array.isArray(draft.externalPaths) &&
        draft.externalPaths.every(path => typeof path === 'string') &&
        (draft.pending === null || ['image', 'video', 'file', 'folder'].includes(draft.pending?.type)) &&
        (draft.editing === null || typeof draft.editing?.text === 'string') &&
        (draft.scrollAnchor === null || Number.isFinite(draft.scrollAnchor?.top))
    )
  ) {
    throw new Error('对话状态无效。')
  }

  const visuals = raw.visuals

  if (!isVisualsUiSnapshot(visuals)) {
    throw new Error('影像页状态无效。')
  }

  if (!isActionsUiSnapshot(raw?.actions)) {
    throw new Error('动作页状态无效。')
  }

  if (!isAppearanceUiSnapshot(raw?.appearance)) {
    throw new Error('造型页状态无效。')
  }

  if (!isSceneUiSnapshot(raw?.scene)) {
    throw new Error('环境页状态无效。')
  }

  if (!isWardrobeDesignUiSnapshot(raw?.wardrobeDesign)) {
    throw new Error('造型制作状态无效。')
  }

  const companionEditors = raw.companionEditors

  if (!isCompanionEditorUiSnapshot(companionEditors)) {
    throw new Error('伙伴编辑状态无效。')
  }

  return structuredClone({
    navigation: normalizeAppNavigation(raw.navigation),
    life: raw.life,
    diary: raw.diary,
    conversation,
    visuals,
    actions: raw.actions,
    appearance: raw.appearance,
    scene: raw.scene,
    wardrobeDesign: raw.wardrobeDesign,
    companionEditors
  })
}

// 仅在本机进程内保留账户视图；字节和文件授权仍由既有资源入口管理。
export function createUiStateBridge(options: UiStateOptions) {
  const states = new Map<string, MainUiStateSnapshot>()

  const inputs = new Map<
    WebContents,
    {
      authSessionId: string
      state: UiInputBusyState
      unbind: () => void
    }
  >()

  const waiting = new Map<string, WaitingReply>()
  let revision = 0
  let disposed = false
  let unregister: (() => void) | undefined
  let owner: { sender: WebContents; accountId: string; authSessionId: string } | null = null

  function releaseOwner(): void {
    if (owner) {
      const { sender, authSessionId } = owner
      owner = null
      sender.removeListener('destroyed', releaseOwner)
      sender.removeListener('render-process-gone', releaseOwner)

      if (!sender.isDestroyed()) {
        try {
          sender.send(IPC.event.uiStateOwnerChanged, { authSessionId, owned: false })
        } catch (error) {
          options.log(`[ui-state] 界面交接资格撤销通知失败：${String(error)}`)
        }
      }
    }
  }

  function forgetInput(sender: WebContents): void {
    inputs.get(sender)?.unbind()
    inputs.delete(sender)
  }

  function clearInputs(): void {
    for (const sender of inputs.keys()) {
      forgetInput(sender)
    }
  }

  function isOwner(sender: WebContents): boolean {
    if (
      owner &&
      (owner.sender.isDestroyed() ||
        owner.accountId !== options.accountId() ||
        owner.authSessionId !== options.authIdentity())
    ) {
      releaseOwner()
    }

    return owner?.sender === sender && !sender.isDestroyed()
  }

  function assignOwner(sender: WebContents, authSessionId: string): void {
    const accountId = assertSession(sender, authSessionId)
    sender.send(IPC.event.uiStateOwnerChanged, { authSessionId, owned: true })

    if (isOwner(sender)) {
      return
    }

    releaseOwner()
    owner = { sender, accountId, authSessionId }
    sender.once('destroyed', releaseOwner)
    sender.once('render-process-gone', releaseOwner)
  }

  function assertSession(sender: WebContents, authSessionId: string, input = false): string {
    const accountId = options.accountId()

    if (
      disposed ||
      sender.isDestroyed() ||
      !accountId ||
      options.authIdentity() !== authSessionId ||
      !(input ? options.isInputSender(sender) : options.isViewSender(sender))
    ) {
      throw new Error('当前界面不能访问此账户状态。')
    }

    return accountId
  }

  function write(sender: WebContents, update: MainUiStateUpdate): MainUiStateSnapshot {
    const accountId = assertSession(sender, update.authSessionId)

    const snapshot = {
      ...stateData(update),
      accountId,
      authSessionId: update.authSessionId,
      revision: ++revision
    }

    states.set(accountId, snapshot)

    return snapshot
  }

  function getSnapshot(): MainUiStateSnapshot | null {
    const accountId = options.accountId()
    const authSessionId = options.authIdentity()
    const saved = accountId ? states.get(accountId) : null

    return saved && authSessionId ? structuredClone({ ...saved, authSessionId }) : null
  }

  function request(win: BrowserWindow, message: UiStateRequest, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const authSessionId = options.authIdentity()

    if (
      !authSessionId ||
      message.authSessionId !== authSessionId ||
      win.isDestroyed() ||
      win.webContents.isDestroyed()
    ) {
      return Promise.reject(new Error('界面交接已失效。'))
    }

    const sender = win.webContents

    return new Promise<void>((resolve, reject) => {
      const onDestroyed = (): void => finish(new Error('界面交接期间窗口已关闭。'))
      const onRendererGone = (): void => finish(new Error('界面交接期间渲染进程已退出。'))

      const onAbort = (): void =>
        finish(signal?.reason instanceof Error ? signal.reason : new Error('界面交接已取消。'))

      const timer = setTimeout(() => finish(new Error('界面状态交接超时。')), 10000)
      sender.once('destroyed', onDestroyed)
      sender.once('render-process-gone', onRendererGone)

      const finish = (error?: Error): void => {
        clearTimeout(timer)
        sender.removeListener('destroyed', onDestroyed)
        sender.removeListener('render-process-gone', onRendererGone)
        signal?.removeEventListener('abort', onAbort)
        waiting.delete(message.requestId)

        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }

      waiting.set(message.requestId, {
        sender,
        authSessionId,
        request: message,
        resolve: () => finish(),
        reject: error => finish(error)
      })
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        sender.send(IPC.event.uiStateRequest, message)
      } catch (error) {
        finish(error instanceof Error ? error : new Error('界面状态发送失败。'))
      }
    })
  }

  function blockedReason(): string | null {
    const activities: UiInputBusyState[] = []

    for (const [sender, input] of inputs) {
      if (sender.isDestroyed() || input.authSessionId !== options.authIdentity() || !options.isInputSender(sender)) {
        forgetInput(sender)
      } else {
        activities.push(input.state)
      }
    }

    if (activities.some(state => state.recording)) {
      return '请结束录音后切换运行模式。'
    }

    if (activities.some(state => state.uploading)) {
      return '附件正在上传，完成或取消后可以切换运行模式。'
    }

    return activities.some(state => state.submitting) ? '请等待消息发送或核对提交结果后切换运行模式。' : null
  }

  function reportInput(sender: WebContents, authSessionId: string, raw: UiInputBusyState): void {
    const state = {
      recording: raw?.recording === true,
      uploading: raw?.uploading === true,
      submitting: raw?.submitting === true
    }

    const existing = inputs.get(sender)

    if (existing) {
      if (
        existing.authSessionId === authSessionId &&
        existing.state.recording === state.recording &&
        existing.state.uploading === state.uploading &&
        existing.state.submitting === state.submitting
      ) {
        return
      }

      existing.authSessionId = authSessionId
      existing.state = state
    } else {
      const onGone = (): void => {
        forgetInput(sender)
        options.onBusyChanged()
      }

      sender.once('destroyed', onGone)
      sender.once('render-process-gone', onGone)
      inputs.set(sender, {
        authSessionId,
        state,
        unbind: () => {
          sender.removeListener('destroyed', onGone)
          sender.removeListener('render-process-gone', onGone)
        }
      })
    }

    options.onBusyChanged()
  }

  function register(ipcMain: IpcMain): () => void {
    ipcMain.handle(IPC.invoke.uiStateGet, (event, authSessionId: string) => {
      if (disposed) {
        return null
      }

      assertSession(event.sender, authSessionId)

      return getSnapshot()
    })
    ipcMain.handle(IPC.invoke.uiStateUpdate, (event, update: MainUiStateUpdate) => {
      assertSession(event.sender, update?.authSessionId)

      if (!isOwner(event.sender) || !options.isActiveSender(event.sender)) {
        throw new Error('当前界面已失去状态保存资格。')
      }

      write(event.sender, update)
    })
    ipcMain.handle(IPC.invoke.uiStateReady, (event, authSessionId: string, restoredRevision: number) => {
      if (disposed) {
        return false
      }

      const accountId = assertSession(event.sender, authSessionId)
      const savedRevision = states.get(accountId)?.revision ?? 0
      const ownsState = isOwner(event.sender)

      if (!options.isActiveSender(event.sender) || (owner && !ownsState) || restoredRevision !== savedRevision) {
        return false
      }

      assignOwner(event.sender, authSessionId)

      return true
    })
    ipcMain.handle(IPC.invoke.uiStateInputBusy, (event, authSessionId: string, raw: UiInputBusyState) => {
      if (disposed) {
        return
      }

      assertSession(event.sender, authSessionId, true)
      reportInput(event.sender, authSessionId, raw)
    })
    ipcMain.handle(IPC.invoke.uiStateReply, (event, reply: UiStateReply) => {
      const pending = waiting.get(reply?.requestId)

      if (!pending || pending.sender !== event.sender) {
        return
      }

      try {
        assertSession(event.sender, reply.authSessionId)

        if (pending.authSessionId !== reply.authSessionId || reply.kind !== pending.request.kind) {
          throw new Error('界面交接账户已变化。')
        }

        if (reply.kind === 'capture') {
          if ('error' in reply) {
            throw new Error(reply.error)
          }

          if (!isOwner(event.sender)) {
            throw new Error('来源界面已失去状态交接资格。')
          }

          write(event.sender, { ...reply.data, authSessionId: reply.authSessionId })
          // 同一个捕获回复确认当前输入资格，避免模式切换早于独立的忙状态 IPC。
          reportInput(event.sender, reply.authSessionId, reply.inputBusy)
        } else if (reply.error) {
          throw new Error(reply.error)
        }

        pending.resolve()
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error('界面交接失败。'))
      }
    })

    unregister = () => {
      for (const channel of [
        IPC.invoke.uiStateGet,
        IPC.invoke.uiStateUpdate,
        IPC.invoke.uiStateReady,
        IPC.invoke.uiStateInputBusy,
        IPC.invoke.uiStateReply
      ]) {
        ipcMain.removeHandler(channel)
      }
    }

    return unregister
  }

  function beginShutdown(): void {
    if (disposed) {
      return
    }

    disposed = true
    releaseOwner()

    for (const pending of waiting.values()) {
      pending.reject(new Error('应用正在退出。'))
    }

    states.clear()
    clearInputs()
  }

  async function prepareRestore(
    win: BrowserWindow,
    target?: AppNavigationTarget,
    signal?: AbortSignal
  ): Promise<() => void> {
    signal?.throwIfAborted()
    const identity = options.authIdentity()

    if (!identity) {
      throw new Error('当前账户状态已失效。')
    }

    const snapshot = getSnapshot()

    if (snapshot && target) {
      const next = normalizeAppNavigation(target)
      snapshot.navigation = next

      if (next.focus.page === 'chat' && next.focus.sessionId) {
        snapshot.conversation.selectedSessionId = next.focus.sessionId
      }
    }

    // 空快照也等待渲染端确认，避免在订阅就绪前发布界面交接资格。
    await request(win, { kind: 'restore', requestId: randomUUID(), authSessionId: identity, snapshot }, signal)

    const validate = (): void => {
      signal?.throwIfAborted()
      const accountId = assertSession(win.webContents, identity)

      if ((states.get(accountId)?.revision ?? 0) !== (snapshot?.revision ?? 0)) {
        throw new Error('来源界面状态已更新，请重新切换运行模式。')
      }
    }

    validate()

    return () => {
      validate()
      assignOwner(win.webContents, identity)
    }
  }

  return {
    register,
    blockedReason,
    getSnapshot,
    isOwner,
    releaseOwner,
    capture: async (win: BrowserWindow, signal?: AbortSignal): Promise<MainUiStateSnapshot | null> => {
      if (!isOwner(win.webContents)) {
        throw new Error('当前界面状态尚未恢复，不能交接。')
      }

      await request(
        win,
        { kind: 'capture', requestId: randomUUID(), authSessionId: options.authIdentity() ?? '' },
        signal
      )

      return getSnapshot()
    },
    prepareRestore,
    restore: async (win: BrowserWindow, target?: AppNavigationTarget): Promise<void> => {
      const claim = await prepareRestore(win, target)
      claim()
    },
    accountChanged: (): void => {
      releaseOwner()
      clearInputs()

      for (const pending of waiting.values()) {
        pending.reject(new Error('界面交接账户已变化。'))
      }
    },
    forgetAccount: (accountId: string): void => {
      states.delete(accountId)
    },
    beginShutdown,
    dispose: (): void => {
      beginShutdown()
      unregister?.()
    }
  }
}
