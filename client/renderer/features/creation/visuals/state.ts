import { atom } from 'nanostores'

import type { VisualDetail, VisualJob, VisualListResponse } from '@protocol'

import type { VisualLibrarySection } from '../../../../../shared/visuals'

import type { VisualReceiptBody } from './api'
import type { VisualPlayCommand, VisualsPresentation } from './types'

export const $visualsLibraryPage = atom<
  (VisualListResponse & { section: VisualLibrarySection; cursor: string | null; jobs: VisualJob[] }) | null
>(null)
export const $visualsJobs = atom<VisualJob[]>([])
export const $visualsLoading = atom(false)
export const $visualsError = atom<string | null>(null)
export const $visualsDetail = atom<{ id: string; detail: VisualDetail } | null>(null)
export const $visualsDetailError = atom<string | null>(null)
export const $visualsPresentation = atom<VisualsPresentation | null>(null)
export const $visualsPresentationError = atom<string | null>(null)
/** 桌面播放指令；`queued` 只表示受理，实际回执才更新呈现事实。 */
export const $visualPlayback = atom<VisualPlayCommand | null>(null)

export const playClients = new Map<
  string,
  {
    id: string
    kind?: VisualReceiptBody['receipt_kind']
    started?: Promise<void>
    terminal?: Promise<void>
  }
>()
