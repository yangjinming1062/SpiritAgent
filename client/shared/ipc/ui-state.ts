import { type ArchiveSearchState, isArchiveSearchState } from '../../../shared/archive-search'
import { isRecord } from '../../../shared/is-record'
import type {
  ActionLibraryGroup,
  ChatAttachment,
  MemoryListRequest,
  MessageQuote,
  PersonaEditableField
} from '../../../shared/protocol'
import { isResourceId } from '../../../shared/resource-id'
import {
  isVisualReferenceSelection,
  type MotionPlanInputs,
  VISUAL_CREATION_INTENTS,
  VISUAL_LIBRARY_SECTIONS,
  type VisualCreationIntent,
  type VisualLibrarySection,
  type VisualReferenceSelection
} from '../../../shared/visuals'

export interface DiaryUiSnapshot {
  search: ArchiveSearchState
  selectedDate: string
  month: string
  scrollTop: number
}

export function isDiaryUiSnapshot(value: unknown): value is DiaryUiSnapshot {
  return (
    isRecord(value) &&
    isArchiveSearchState(value.search) &&
    typeof value.selectedDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value.selectedDate) &&
    typeof value.month === 'string' &&
    /^\d{4}-\d{2}-01$/.test(value.month) &&
    typeof value.scrollTop === 'number' &&
    Number.isFinite(value.scrollTop) &&
    value.scrollTop >= 0
  )
}

export interface CompanionMemoryDraft {
  content: string
  baseContent: string
  baseVersion: number
}

export function isCompanionMemoryDraft(draft: unknown): draft is CompanionMemoryDraft {
  return (
    isRecord(draft) &&
    typeof draft.content === 'string' &&
    typeof draft.baseContent === 'string' &&
    typeof draft.baseVersion === 'number' &&
    Number.isSafeInteger(draft.baseVersion) &&
    draft.baseVersion >= 0
  )
}

export interface CompanionMemoryBrowser {
  status: NonNullable<MemoryListRequest['status']>
  query: string
  page: number
  cursors: (string | null)[]
  scrollTop: number
}

export interface CompanionEditorUiSnapshot {
  persona: {
    values: Record<PersonaEditableField, string>
    base: Record<PersonaEditableField, string | null>
  } | null
  memory: {
    presetId: string
    section: 'recall' | 'profile'
    browsers: Record<string, CompanionMemoryBrowser>
    drafts: Record<string, CompanionMemoryDraft>
    profileDrafts: Record<string, CompanionMemoryDraft>
  }
}

const PERSONA_FIELDS = ['name', 'personality', 'relationship', 'speaking_style', 'age', 'occupation', 'background']

export function isCompanionEditorUiSnapshot(value: unknown): value is CompanionEditorUiSnapshot {
  if (!isRecord(value) || !isRecord(value.memory)) {
    return false
  }

  const persona = value.persona
  const memory = value.memory

  const validFields = (fields: unknown, keys: string[], nullable = false): boolean =>
    isRecord(fields) && keys.every(key => typeof fields[key] === 'string' || (nullable && fields[key] === null))

  return (
    (persona === null ||
      (isRecord(persona) &&
        validFields(persona.values, PERSONA_FIELDS) &&
        validFields(persona.base, PERSONA_FIELDS, true))) &&
    typeof memory.presetId === 'string' &&
    (memory.section === 'recall' || memory.section === 'profile') &&
    isRecord(memory.browsers) &&
    Object.values(memory.browsers).every(
      browser =>
        isRecord(browser) &&
        ['active', 'candidate', 'invalidated', 'expired'].includes(String(browser.status)) &&
        typeof browser.query === 'string' &&
        typeof browser.page === 'number' &&
        Number.isSafeInteger(browser.page) &&
        browser.page >= 0 &&
        Array.isArray(browser.cursors) &&
        browser.cursors.length > browser.page &&
        browser.cursors[0] === null &&
        browser.cursors.every(cursor => cursor === null || typeof cursor === 'string') &&
        typeof browser.scrollTop === 'number' &&
        Number.isFinite(browser.scrollTop) &&
        browser.scrollTop >= 0
    ) &&
    isRecord(memory.drafts) &&
    Object.values(memory.drafts).every(isCompanionMemoryDraft) &&
    isRecord(memory.profileDrafts) &&
    Object.values(memory.profileDrafts).every(isCompanionMemoryDraft)
  )
}

/** 创作草稿：描述、整理结果与待确认计划；只在本机内存与模式交接中保留。 */
export interface StudioUiSnapshot {
  intent: VisualCreationIntent
  description: string
  preview: Record<string, unknown> | null
  refinement: string
  reference?: VisualReferenceSelection | null
  submissionUncertain?: boolean
}

interface VisualLibraryUiSnapshot {
  studio: StudioUiSnapshot
  query: string
  mediaKind: 'all' | 'image' | 'video'
  source: string
  page: number
  cursors: (string | null)[]
  scrollTop?: number
}

export interface VisualsUiSnapshot {
  section: VisualLibrarySection
  sections: Record<VisualLibrarySection, VisualLibraryUiSnapshot>
  analysisNotes?: Record<string, string>
  analysisSelections?: Record<string, string>
}

export function isStudioUiSnapshot(value: unknown): value is StudioUiSnapshot {
  return (
    isRecord(value) &&
    (value.intent === 'photo' || value.intent === 'video' || value.intent === 'motion') &&
    typeof value.description === 'string' &&
    typeof value.refinement === 'string' &&
    (value.reference == null || isVisualReferenceSelection(value.reference)) &&
    (value.submissionUncertain === undefined || typeof value.submissionUncertain === 'boolean') &&
    (value.preview === null || isRecord(value.preview))
  )
}

function isVisualLibraryUiSnapshot(value: unknown, section: VisualLibrarySection): value is VisualLibraryUiSnapshot {
  if (!isRecord(value) || !isStudioUiSnapshot(value.studio)) {
    return false
  }

  const { studio } = value

  return (
    typeof value.query === 'string' &&
    (value.mediaKind === 'all' || value.mediaKind === 'image' || value.mediaKind === 'video') &&
    typeof value.source === 'string' &&
    (value.scrollTop === undefined ||
      (typeof value.scrollTop === 'number' && Number.isFinite(value.scrollTop) && value.scrollTop >= 0)) &&
    typeof value.page === 'number' &&
    Number.isSafeInteger(value.page) &&
    value.page >= 0 &&
    Array.isArray(value.cursors) &&
    value.cursors.every(cursor => cursor === null || isResourceId(cursor)) &&
    value.page < value.cursors.length &&
    VISUAL_CREATION_INTENTS[section].some(intent => intent === studio.intent)
  )
}

export function isVisualsUiSnapshot(value: unknown): value is VisualsUiSnapshot {
  return (
    isRecord(value) &&
    VISUAL_LIBRARY_SECTIONS.some(section => section === value.section) &&
    isVisualLibrarySections(value.sections) &&
    (value.analysisNotes === undefined ||
      (isRecord(value.analysisNotes) && Object.values(value.analysisNotes).every(note => typeof note === 'string'))) &&
    (value.analysisSelections === undefined ||
      (isRecord(value.analysisSelections) &&
        Object.values(value.analysisSelections).every(selection => typeof selection === 'string')))
  )
}

function isVisualLibrarySections(value: unknown): value is VisualsUiSnapshot['sections'] {
  return isRecord(value) && VISUAL_LIBRARY_SECTIONS.every(section => isVisualLibraryUiSnapshot(value[section], section))
}

/** 动作整理预览：客户端不解析草稿结构，只展示服务端给出的摘要与细节。 */
export interface ActionComposerPreview {
  draft: Record<string, unknown>
  summary: string
  details: { label: string; value: string }[]
}

/** 动作编辑器草稿：当前编辑对象、描述、补充意见、整理结果与预期修改版本。 */
export interface ActionComposerSnapshot {
  actionId: string | null
  expectedUpdatedAt: string | null
  description: string
  refinement: string
  preview: ActionComposerPreview | null
}

export interface ActionsUiSnapshot {
  composer: ActionComposerSnapshot | null
  group?: ActionLibraryGroup
  query?: string
}

function isActionComposerPreview(value: unknown): value is ActionComposerPreview {
  return (
    isRecord(value) &&
    isRecord(value.draft) &&
    typeof value.summary === 'string' &&
    Array.isArray(value.details) &&
    value.details.every(
      detail => isRecord(detail) && typeof detail.label === 'string' && typeof detail.value === 'string'
    )
  )
}

export function isActionsUiSnapshot(value: unknown): value is ActionsUiSnapshot {
  return (
    isRecord(value) &&
    (value.group === undefined || value.group === 'in_library' || value.group === 'not_in_library') &&
    (value.query === undefined || typeof value.query === 'string') &&
    (value.composer === null ||
      (isRecord(value.composer) &&
        (value.composer.actionId === null || typeof value.composer.actionId === 'string') &&
        (value.composer.expectedUpdatedAt === null || typeof value.composer.expectedUpdatedAt === 'string') &&
        typeof value.composer.description === 'string' &&
        typeof value.composer.refinement === 'string' &&
        (value.composer.preview === null || isActionComposerPreview(value.composer.preview))))
  )
}

/** 造型制作输入：描述、当前草稿与各草稿未提交的输入文本。 */
export interface AppearanceUiSnapshot {
  text: string
  draftId: string | null
  draftTexts: Record<string, string>
  libraryQuery?: string
}

export function isAppearanceUiSnapshot(value: unknown): value is AppearanceUiSnapshot {
  return (
    isRecord(value) &&
    typeof value.text === 'string' &&
    (value.libraryQuery === undefined || typeof value.libraryQuery === 'string') &&
    (value.draftId === null || typeof value.draftId === 'string') &&
    isRecord(value.draftTexts) &&
    Object.values(value.draftTexts).every(text => typeof text === 'string')
  )
}

/** 环境动态整理计划：预览与生成时冻结的输入绑定；表单变化后作废，必须重新整理。 */
export interface SceneMotionPlan {
  preview: { draft: Record<string, unknown> | null; summary: string }
  inputs: MotionPlanInputs
}

/** 环境动态制作草稿：描述、时段与待确认的整理计划。 */
export interface SceneMotionDraft {
  description: string
  phase: '' | 'dawn' | 'day' | 'dusk' | 'night'
  plan: SceneMotionPlan | null
}

/** 环境创建说明与各场景未提交的编辑、动态制作草稿。 */
export interface SceneUiSnapshot {
  notes: string
  editDrafts: Record<string, { title: string; description: string }>
  motionDrafts: Record<string, SceneMotionDraft>
}

const MOTION_PHASES = ['', 'dawn', 'day', 'dusk', 'night'] as const

function isSceneMotionPlan(value: unknown): value is SceneMotionPlan {
  return (
    isRecord(value) &&
    isRecord(value.preview) &&
    (value.preview.draft === null || isRecord(value.preview.draft)) &&
    typeof value.preview.summary === 'string' &&
    isRecord(value.inputs) &&
    typeof value.inputs.description === 'string' &&
    typeof value.inputs.sceneId === 'string' &&
    MOTION_PHASES.includes(value.inputs.phase as (typeof MOTION_PHASES)[number])
  )
}

export function isSceneUiSnapshot(value: unknown): value is SceneUiSnapshot {
  return (
    isRecord(value) &&
    typeof value.notes === 'string' &&
    isRecord(value.editDrafts) &&
    Object.values(value.editDrafts).every(
      draft => isRecord(draft) && typeof draft.title === 'string' && typeof draft.description === 'string'
    ) &&
    isRecord(value.motionDrafts) &&
    Object.values(value.motionDrafts).every(
      draft =>
        isRecord(draft) &&
        typeof draft.description === 'string' &&
        MOTION_PHASES.includes(draft.phase as (typeof MOTION_PHASES)[number]) &&
        (draft.plan === null || isSceneMotionPlan(draft.plan))
    )
  )
}

export interface WardrobeDesignMessage {
  role: 'user' | 'system'
  text: string
  tone?: 'error' | 'info'
}

/** 单个草稿的制作会话：尚未落库的对话与「结果待核对」状态（生成与确认在途都算待核对）。 */
export interface WardrobeDesignSessionSnapshot {
  sessionId: string | null
  messages: WardrobeDesignMessage[]
  awaitingResult: boolean
  /** 新建在途时已存在的草稿；目标窗口据此把服务端新出现的草稿关联回本次创建。 */
  knownDraftIds?: string[]
}

/** 造型制作会话按草稿交接：草稿图与参考图另有服务端或账户级副本。 */
export interface WardrobeDesignUiSnapshot {
  sessions: WardrobeDesignSessionSnapshot[]
}

function isWardrobeDesignMessage(value: unknown): value is WardrobeDesignMessage {
  return (
    isRecord(value) &&
    (value.role === 'user' || value.role === 'system') &&
    typeof value.text === 'string' &&
    (value.tone === undefined || value.tone === 'error' || value.tone === 'info')
  )
}

export function isWardrobeDesignUiSnapshot(value: unknown): value is WardrobeDesignUiSnapshot {
  return (
    isRecord(value) &&
    Array.isArray(value.sessions) &&
    value.sessions.every(
      session =>
        isRecord(session) &&
        (session.sessionId === null || typeof session.sessionId === 'string') &&
        typeof session.awaitingResult === 'boolean' &&
        (session.knownDraftIds === undefined ||
          (Array.isArray(session.knownDraftIds) && session.knownDraftIds.every(id => typeof id === 'string'))) &&
        Array.isArray(session.messages) &&
        session.messages.every(isWardrobeDesignMessage)
    )
  )
}

export type MainConversationPendingAttachment =
  | { type: 'image'; value: string; fileName?: string }
  | {
      type: 'video'
      fileName: string
      path: string
      status: 'error' | 'ready' | 'uploading'
      url?: string
      error?: string
    }
  | { type: 'file'; fileName: string; path: string }
  | { type: 'folder'; folderName: string; path: string }

export interface ConversationScrollAnchor {
  messageKey?: string
  offset: number
  top: number
  followBottom: boolean
}

export interface MainConversationDraftSnapshot {
  selectedSessionId: string | null
  drafts: {
    sessionId: string | null
    text: string
    quote?: MessageQuote | null
    pending: MainConversationPendingAttachment | null
    externalPaths: string[]
    editing: {
      sessionId: string
      sourceMessageId: string
      text: string
      attachments?: ChatAttachment[]
    } | null
    scrollAnchor: ConversationScrollAnchor | null
  }[]
}
