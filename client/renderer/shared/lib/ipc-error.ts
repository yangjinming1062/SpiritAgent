import { getStrings } from '@/shared/strings'
import { errorMessage } from '@runtime'

import { classifyError } from '../../../../shared/error-classification'
import { ApiError } from '../../../../shared/errors'

export function ipcErrorStatus(error: unknown): number | null {
  return error instanceof ApiError ? error.status : null
}

export function ipcErrorCode(error: unknown): string | null {
  return error instanceof ApiError ? error.code : null
}

function isClientErrorIpc(error: unknown): boolean {
  const status = ipcErrorStatus(error)

  return status !== null && status >= 400 && status < 500
}

export function isUncertainMutationIpc(error: unknown): boolean {
  return !isClientErrorIpc(error) || ipcErrorStatus(error) === 408
}

export function backendDetailMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.business.message : fallback
}

export function failureText(error: unknown, fallback: string): string {
  if (error instanceof ApiError && error.business.message) {
    return error.business.message
  }

  const text = typeof error === 'string' ? error : errorMessage(error, fallback)

  return (
    text
      .replace(/^Error invoking remote method 'spiritagent:[^']+':\s*/, '')
      .replace(/^(?:Error|SessionError):\s*/, '')
      .trim() || fallback
  )
}

export function readableError(error: unknown, fallback: string) {
  const detail = failureText(error, fallback)
  const { notifications, brand } = getStrings()
  const messages = notifications.errors
  const kind = classifyError(error instanceof ApiError ? error : detail)
  let message = detail

  if (/method not allowed/i.test(detail)) {
    message = messages.methodNotAllowed(brand.fullName)
  } else if (/microphone permission/i.test(detail)) {
    message = messages.microphonePermission
  } else if (kind !== 'unknown') {
    message = messages.byKind[kind]
  } else if (detail.length > 180) {
    message = fallback || messages.byKind.unknown
  }

  return { message, detail: message === detail ? undefined : detail }
}
