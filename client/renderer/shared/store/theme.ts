import { atom } from 'nanostores'

import { reportPreference } from '@/shared/lib/preference'
import { persistString, storedString } from '@/shared/lib/storage'
import { preferencesApi } from '@/shared/platform/desktop'
import {
  getUiEffect,
  getUiPalette,
  normalizeUiTheme,
  type SpiritAgentUiTheme,
  UI_THEME_URL_PARAM
} from '@ipc/contracts'

const THEME_STORAGE_KEY = 'da.ui.theme'

// 主进程给首帧播种，后续变更由 IPC 同步。
function resolveInitialTheme(): SpiritAgentUiTheme {
  const params = new URLSearchParams(window.location.search)
  const seeded = params.get(UI_THEME_URL_PARAM)

  if (seeded !== null) {
    params.delete(UI_THEME_URL_PARAM)
    const query = params.toString()
    const path = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`

    try {
      window.history.replaceState(window.history.state, '', path)
    } catch {
      // 受限 History 环境只影响参数清理，不影响镜像主题的优先级。
    }

    return normalizeUiTheme(seeded)
  }

  return normalizeUiTheme(storedString(THEME_STORAGE_KEY))
}

export const $theme = atom(resolveInitialTheme())
apply($theme.get())

function apply(theme: SpiritAgentUiTheme): void {
  const root = document.documentElement

  if (theme === $theme.get() && root.dataset.theme === theme) {
    return
  }

  root.dataset.theme = theme
  root.dataset.palette = getUiPalette(theme)
  root.dataset.effect = getUiEffect(theme)
  $theme.set(theme)
  persistString(THEME_STORAGE_KEY, theme)
}

export function setUiTheme(theme: SpiritAgentUiTheme): void {
  apply(theme)
  reportPreference('ui.theme', theme)
}

// 各业务入口订阅主进程广播，同步窗口间的主题选择。
export function initUiThemeSync(): () => void {
  return preferencesApi().onUiThemeChanged(payload => apply(normalizeUiTheme(payload.theme)))
}
