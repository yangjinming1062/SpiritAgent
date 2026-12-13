import type { Net } from 'electron'

import { type ApiArguments, type ApiOperationKey, type ApiResponse } from '../../../shared/api'
import { CLIENT_LIMITS } from '../../shared/constants'

import { createBackendClient } from './client'

export function createElectronFetch(electronNet: Pick<Net, 'fetch'>): typeof globalThis.fetch {
  return (input, init) => electronNet.fetch(input instanceof URL ? input.href : input, init)
}

export function createBackendHttp(fetchImpl: typeof globalThis.fetch) {
  function invoke<K extends ApiOperationKey>(
    baseUrl: string,
    token: string | undefined,
    operation: K,
    ...args: ApiArguments<K>
  ): Promise<ApiResponse<K>> {
    return createBackendClient({ baseUrl, fetch: fetchImpl, token }).invoke(operation, ...args)
  }

  async function mintWsTicket(baseUrl: string, token: string, streamId?: string): Promise<string> {
    const response = await invoke(
      baseUrl,
      token,
      'gateway.gateway_ticket',
      {
        body: streamId ? { stream_id: streamId } : undefined
      },
      { timeoutMs: CLIENT_LIMITS.backendRequestTimeoutMs }
    )

    if (
      typeof response?.ticket !== 'string' ||
      !response.ticket.trim() ||
      !Number.isSafeInteger(response.expires_in) ||
      response.expires_in <= 0
    ) {
      throw new Error('Backend returned an invalid WebSocket ticket')
    }

    return response.ticket
  }

  return { invoke, mintWsTicket }
}

export type BackendHttp = ReturnType<typeof createBackendHttp>
