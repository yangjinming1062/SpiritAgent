import { initAppNavigation } from '@/app/navigation/app-navigation'
import { installAppUiStateSync } from '@/app/workflows/app-ui-state'
import { initCompanionPrefsSync } from '@/features/character'
import { applyNoBlurIfNeeded } from '@/shared/lib/apply-no-blur'
import { initLocaleSync } from '@/shared/store/locale'
import { $presentation, hydratePresentation } from '@/shared/store/presentation'
import { $surfaceRole, hydrateSurfaces } from '@/shared/store/surfaces'
import { initUiThemeSync } from '@/shared/store/theme'

import { bindPresentation } from './bind-presentation'

// 各窗口入口在渲染前调用一次的公共初始化；窗口角色（setSurfaceRole）由入口先行登记。
export function initRenderer(): void {
  const stopNavigation = initAppNavigation()

  if (import.meta.hot) {
    import.meta.hot.dispose(stopNavigation)
  }

  applyNoBlurIfNeeded()
  bindPresentation()
  initUiThemeSync()
  initLocaleSync()
  initCompanionPrefsSync()
  hydrateSurfaces()
  const stopPresentation = hydratePresentation()

  // Freeze the source, including portal dialogs, before the following capture IPC is handled.
  const stopWindowInput =
    $surfaceRole.get() === 'desktop'
      ? undefined
      : $presentation.subscribe(state => {
          document.body.inert = !state.windowInputEnabled
        })

  const stopUiState = installAppUiStateSync()

  if (import.meta.hot) {
    import.meta.hot.dispose(stopUiState)
    import.meta.hot.dispose(stopPresentation)

    if (stopWindowInput) {
      import.meta.hot.dispose(stopWindowInput)
    }
  }
}
