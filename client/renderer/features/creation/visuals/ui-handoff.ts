import type { UiStateHandoff } from '@/shared/types/ui-handoff'

import { $visualsUiRevision, exportVisualsUiSnapshot, importVisualsUiSnapshot } from './visuals-state'

export const visualsUiHandoff: UiStateHandoff<'visuals'> = {
  revision: $visualsUiRevision,
  capture: exportVisualsUiSnapshot,
  apply: importVisualsUiSnapshot
}
