import { type ApiTransport, createHttpClient, type HttpFetch } from '../../../shared/api'
import { ApiError } from '../../../shared/errors'
import { normalizeBaseUrl } from '../shared/config'

interface BackendClientOptions {
  baseUrl: string
  fetch: HttpFetch
  token?: string
}

export function isRetryableBackendError(error: unknown): boolean {
  return error instanceof ApiError && (error.isNetwork || error.isServerError)
}

export function createBackendClient({ baseUrl, token, fetch }: BackendClientOptions): ApiTransport {
  return createHttpClient({
    baseUrl: normalizeBaseUrl(baseUrl),
    fetch,
    headers: () => ({
      'User-Agent': 'SpiritAgentDesktop (Electron)',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    })
  })
}
