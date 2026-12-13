import { initAppNavigation } from '@/app/navigation/app-navigation'
import { installAppUiStateSync } from '@/app/workflows/app-ui-state'
import { initCompanionPrefsSync } from '@/features/character'
import { initTransparency } from '@/shared/lib/apply-no-blur'
import { initLocaleSync } from '@/shared/store/locale'
import { $presentation, hydratePresentation } from '@/shared/store/presentation'
import { $surfaceRole, hydrateSurfaces } from '@/shared/store/surfaces'
import { initUiThemeSync } from '@/shared/store/theme'

import { bindPresentation } from './bind-presentation'

// 各窗口入口在渲染前调用一次的公共初始化；窗口角色（setSurfaceRole）由入口先行登记。
export function initRenderer(): void {
  const role = $surfaceRole.get()
  const dispose = [initAppNavigation(), initTransparency(role !== 'sprite')]
  bindPresentation()
  dispose.push(initUiThemeSync(), initLocaleSync(), initCompanionPrefsSync(), hydrateSurfaces(), hydratePresentation())

  // 移交前冻结来源窗口，包括通过 Portal 挂载的对话框。
  if (role !== 'desktop') {
    dispose.push(
      $presentation.subscribe(state => {
        document.body.inert = !state.windowInputEnabled
      })
    )
  }

  dispose.push(installAppUiStateSync())

  const hot = import.meta.hot

  if (hot) {
    for (const stop of dispose) {
      hot.dispose(stop)
    }
  }
}
