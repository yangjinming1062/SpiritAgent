import type { LifeReaderState } from '../../../../shared/life-reader-state'
import type { AppNavigationTarget } from '../desktop-presentation'
import type {
  ActionsUiSnapshot,
  AppearanceUiSnapshot,
  CompanionEditorUiSnapshot,
  DiaryUiSnapshot,
  MainConversationDraftSnapshot,
  PendingAttachment,
  SceneUiSnapshot,
  VisualsUiSnapshot,
  WardrobeDesignUiSnapshot
} from '../ui-state'

export type DesktopSurfaceOpenPayload = AppNavigationTarget

export interface MainUiStateData {
  navigation: AppNavigationTarget
  life: LifeReaderState
  diary: DiaryUiSnapshot
  conversation: MainConversationDraftSnapshot
  visuals: VisualsUiSnapshot
  actions: ActionsUiSnapshot
  appearance: AppearanceUiSnapshot
  scene: SceneUiSnapshot
  wardrobeDesign: WardrobeDesignUiSnapshot
  companionEditors: CompanionEditorUiSnapshot
}

export interface MainUiStateSnapshot extends MainUiStateData {
  accountId: string
  authSessionId: string
  revision: number
}

export interface MainUiStateUpdate extends Omit<MainUiStateData, 'conversation'> {
  authSessionId: string
  // 仅增量保存可引用同会话已确认的附件版本。跨窗交接始终携带完整列表。
  conversation: MainConversationDraftSnapshot<PendingAttachment[] | number>
}

export interface UiInputBusyState {
  recording: boolean
  uploading: boolean
  submitting: boolean
}

export type UiStateRequest =
  | { kind: 'capture'; requestId: string; authSessionId: string }
  | { kind: 'restore'; requestId: string; authSessionId: string; snapshot: MainUiStateSnapshot | null }

export type UiStateReply = { requestId: string; authSessionId: string } & (
  | { kind: 'capture'; data: MainUiStateData; inputBusy: UiInputBusyState }
  | { kind: 'restore' }
  | { kind: UiStateRequest['kind']; error: string }
)
