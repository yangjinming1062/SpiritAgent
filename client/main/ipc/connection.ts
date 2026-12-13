import type { WebContents } from 'electron'

import type { AssetRequest, DesktopApiOperationKey, DesktopAssetRequest, SpiritAgentApiRequest } from '@ipc/contracts'

import type { ApiArguments } from '../../../shared/api'
import { ApiError } from '../../../shared/errors'
import { isRecord } from '../../../shared/is-record'
import { isResourceId } from '../../../shared/resource-id'
import { hasText } from '../../../shared/validation'
import type { DesktopGateway } from '../backend/gateway'
import type { BackendHttp } from '../backend/http'
import { assertApiOperationAllowed } from '../security/api-allowlist'
import type { BackendConnection, GetCurrentAuth } from '../shared/backend-port'
import type { MainIpc } from '../shared/ipc'
import { dataUrlFromBuffer, mimeTypeForPath } from '../shared/mime'
import { sendToSender } from '../shared/utils'

import { apiResult } from './api-result'
import { type AssetDiskCache, fetchAsset, resolveBackendAssetUrl } from './asset-disk-cache'
import type { CachedAsset } from './media-record'
import type { SessionHistoryDiskCache } from './session-history-disk-cache'

export function createBackendCaller({
  getCurrentAuth,
  getPublicBaseUrl
}: {
  getCurrentAuth: GetCurrentAuth
  getPublicBaseUrl?: () => string | null
}) {
  return async <T>(sender: WebContents, call: (connection: BackendConnection) => Promise<T>): Promise<T> => {
    const owner = getCurrentAuth()
    const baseUrl = owner ? owner.baseUrl : getPublicBaseUrl?.()

    if (!baseUrl) {
      throw new Error('No backend configured for this session')
    }

    const assertOwner = () => {
      const current = getCurrentAuth()

      if (current?.sessionId !== owner?.sessionId) {
        throw new Error('API authentication changed during request')
      }

      return current
    }

    try {
      const result = await call({ baseUrl, token: owner?.token ?? null })
      assertOwner()

      return result
    } catch (error) {
      const current = assertOwner()

      if (error instanceof ApiError && error.isLoginExpired && current && current.token === owner?.token) {
        sendToSender(sender, 'spiritagent:auth:session-expired', current.sessionId)
      }

      throw error
    }
  }
}

interface BackendAssetReaderDeps {
  assetDiskCache: AssetDiskCache
  assetFetchTimeoutMs: number
  getPublicBaseUrl: () => string | null
  fetchImpl: typeof globalThis.fetch
  getCurrentAuth: GetCurrentAuth
  getSelectedAccountId: () => string | null
}

interface ConnectionIpcDeps {
  assetDiskCache: AssetDiskCache
  invokeApi: BackendHttp['invoke']
  gateway: DesktopGateway
  sessionHistoryDiskCache: SessionHistoryDiskCache
  getCurrentAuth: GetCurrentAuth
  getSelectedAccountId: () => string | null
  ipcMain: MainIpc
  readAsset: ReturnType<typeof createBackendAssetReader>
}

function isCompanionIdentityAsset(rawUrl: string, baseUrl: string): boolean {
  const { pathname } = new URL(rawUrl, baseUrl)

  return pathname.startsWith('/api/companion/asset/')
}

export function createBackendAssetReader({
  assetDiskCache,
  assetFetchTimeoutMs,
  getPublicBaseUrl,
  fetchImpl,
  getCurrentAuth,
  getSelectedAccountId
}: BackendAssetReaderDeps): (sender: WebContents, request: AssetRequest) => Promise<CachedAsset> {
  const callBackend = createBackendCaller({ getCurrentAuth, getPublicBaseUrl })

  async function readAsset(sender: WebContents, request: AssetRequest): Promise<CachedAsset> {
    const raw = request.url
    const accountId = getSelectedAccountId()
    const auth = getCurrentAuth()

    if (auth && auth.accountId !== accountId) {
      throw new Error('Asset account changed before dispatch')
    }

    const assertCurrentAuth = (): void => {
      if (getCurrentAuth()?.sessionId !== auth?.sessionId || getSelectedAccountId() !== accountId) {
        throw new Error('Asset authentication changed while loading')
      }
    }

    if (!auth && request.preferCache && !request.reload && accountId) {
      // 离线启动可直接恢复本机资产。
      const cached = await assetDiskCache.get(accountId, raw)
      assertCurrentAuth()

      if (cached) {
        return cached
      }
    }

    return callBackend(sender, async connection => {
      assertCurrentAuth()

      if (request.preferCache || request.reload || isCompanionIdentityAsset(raw, connection.baseUrl)) {
        if (!accountId) {
          throw new Error('An account is required to cache assets')
        }

        const asset = await assetDiskCache.ensureCached({
          accountId,
          authSessionId: auth?.sessionId,
          preferCache: request.preferCache,
          reload: request.reload,
          baseUrl: connection.baseUrl,
          // 包括读盘未命中、排队重载和正文中断后的第二次请求。
          fetchFn: (target, init) => {
            assertCurrentAuth()

            return fetchImpl(target, init)
          },
          rawUrl: raw,
          timeoutMs: assetFetchTimeoutMs,
          token: connection.token || undefined
        })

        assertCurrentAuth()

        return asset
      }

      const { asset } = await fetchAsset(fetchImpl, resolveBackendAssetUrl(raw, connection.baseUrl), {
        headers: connection.token ? { Authorization: `Bearer ${connection.token}` } : {},
        signal: AbortSignal.timeout(assetFetchTimeoutMs)
      })

      assertCurrentAuth()

      return asset
    })
  }

  return readAsset
}

export function registerConnectionIpc({
  assetDiskCache,
  invokeApi,
  gateway,
  sessionHistoryDiskCache,
  getCurrentAuth,
  getSelectedAccountId,
  ipcMain,
  readAsset
}: ConnectionIpcDeps): void {
  const callBackend = createBackendCaller({ getCurrentAuth })

  ipcMain.handle(
    'spiritagent:api',
    apiResult(async (event, request: SpiritAgentApiRequest) => {
      assertApiOperationAllowed(request?.operation)

      const auth = getCurrentAuth()

      if (!auth || request.authSessionId !== auth.sessionId || !isRecord(request.input)) {
        throw new Error('API authentication changed before dispatch')
      }

      if (request.operation === 'sessions.snapshot') {
        const inputPath: unknown = request.input.path
        const sessionId = isRecord(inputPath) ? inputPath.session_id : undefined

        if (!isResourceId(sessionId)) {
          throw new Error('A conversation is required')
        }

        return sessionHistoryDiskCache.synchronize(auth.accountId, sessionId, () =>
          callBackend(event.sender, connection => {
            const load = (streamId?: string, signal?: AbortSignal) =>
              invokeApi(
                connection.baseUrl,
                connection.token || undefined,
                'sessions.snapshot',
                {
                  path: { session_id: sessionId },
                  query: streamId ? { stream_id: streamId } : {}
                },
                { signal }
              )

            return gateway.synchronize(auth.sessionId, sessionId, load, event.sender.id)
          })
        )
      }

      return callBackend(event.sender, connection =>
        invokeApi<DesktopApiOperationKey>(
          connection.baseUrl,
          connection.token || undefined,
          request.operation,
          ...([request.input] as ApiArguments<DesktopApiOperationKey>)
        )
      )
    })
  )

  function assertAssetOwner(request: DesktopAssetRequest & { cacheOnly?: boolean }, bytes = false) {
    if (
      !hasText(request?.url) ||
      (request.preferCache !== undefined && typeof request.preferCache !== 'boolean') ||
      (request.reload !== undefined && typeof request.reload !== 'boolean') ||
      (request.cacheOnly !== undefined && (bytes || typeof request.cacheOnly !== 'boolean'))
    ) {
      throw new Error('Invalid asset request')
    }

    // 启动头像恢复早于鉴权完成，只允许读取同一账户的磁盘副本。
    if (
      request.accountId !== getSelectedAccountId() ||
      (!request.cacheOnly && request.authSessionId !== (getCurrentAuth()?.sessionId ?? null))
    ) {
      throw new Error('Asset request belongs to a different session')
    }
  }

  ipcMain.handle('spiritagent:api:asset', async (event, request) => {
    assertAssetOwner(request)
    const { accountId, cacheOnly, url } = request

    const asset = cacheOnly
      ? accountId
        ? await assetDiskCache.get(accountId, url)
        : null
      : await readAsset(event.sender, request)

    assertAssetOwner(request)

    return asset && dataUrlFromBuffer(asset.buffer, asset.mime)
  })

  ipcMain.handle('spiritagent:api:asset-buffer', async (event, request) => {
    assertAssetOwner(request, true)
    const asset = await readAsset(event.sender, request)
    assertAssetOwner(request, true)
    const mime = asset.mime.split(';', 1)[0].trim().toLowerCase()

    return {
      bytes: asset.buffer,
      mime: mime && mime !== 'application/octet-stream' ? mime : mimeTypeForPath(request.url.split(/[?#]/, 1)[0])
    }
  })
}
