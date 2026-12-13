import type { dialog } from 'electron'

import { errorMessage } from '@runtime'

import { getCurrentLanguage } from './client-language'

export function showAccountRemovalError(dialogApi: Pick<typeof dialog, 'showErrorBox'>, error: unknown): void {
  dialogApi.showErrorBox(
    getCurrentLanguage() === 'en' ? 'Could not remove account' : '移除账户失败',
    errorMessage(error)
  )
}
