import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { sleep } from '@runtime'

import { apiErrorFromResponse } from '../../../shared/api'
import { ApiError } from '../../../shared/errors'
import { isAccountId } from '../../shared/accounts'
import { assetKey } from '../../shared/asset-url'
import { mimeTypeForPath } from '../shared/mime'

import { type CachedAsset, createMediaRecords, digestOf, MAX_ASSET_BYTES } from './media-record'

export interface AssetDiskCacheOptions {
  spiritagentHome: string
}

export interface EnsureAssetOptions {
  preferCache?: boolean
  reload?: boolean
  baseUrl: string
  fetchFn: typeof globalThis.fetch
  rawUrl: string
  timeoutMs: number
  authSessionId?: string
  token?: string
}

export interface AssetDiskCache {
  clear: (accountId: string) => Promise<void>
  ensureCached: (opts: EnsureAssetOptions & { accountId: string }) => Promise<CachedAsset>
  get: (accountId: string, rawUrl: string) => Promise<CachedAsset | null>
}

function normalizeAssetKey(rawUrl: string): string {
  const { host, pathname, search } = new URL(rawUrl, 'http://127.0.0.1:8000')

  return crypto.hash('sha1', assetKey(host + pathname + search))
}

/** 此入口始终请求整个文件。分段和校验失败的响应不能作为可播放成品。 */
async function readAssetBody(response: Response): Promise<Buffer> {
  const { headers, body: stream } = response
  const rawSize = headers.get('content-length')
  const size = Number(rawSize)
  const encoding = headers.get('content-encoding')?.toLowerCase()
  const hash = headers.get('x-content-sha256')?.toLowerCase()
  const digest = digestOf(headers.get('etag'))
  const expected = digest ?? hash

  if (
    (digest && hash !== undefined && digest !== hash) ||
    (expected !== undefined && !/^[a-f0-9]{64}$/.test(expected))
  ) {
    await stream?.cancel()
    throw new Error('Invalid asset checksum headers')
  }

  if (
    response.status !== 200 ||
    !stream ||
    headers.has('content-range') ||
    (rawSize !== null && (!/^\d+$/.test(rawSize) || !size || size > MAX_ASSET_BYTES))
  ) {
    await stream?.cancel()
    throw new Error(`Incomplete asset response (HTTP ${response.status})`)
  }

  // 编码或分块响应按实际字节扩容，避免为每个片段保留一个对象。
  const exact = !encoding || encoding === 'identity' ? size : 0
  const buffer = exact ? new ArrayBuffer(exact) : new ArrayBuffer(0, { maxByteLength: MAX_ASSET_BYTES })
  const bytes = new Uint8Array(buffer)
  const verifier = expected ? crypto.createHash('sha256') : null
  let length = 0

  for await (const chunk of stream) {
    const end = length + chunk.byteLength

    if (end > (exact || MAX_ASSET_BYTES)) {
      throw new Error('Invalid asset length')
    }

    if (end > buffer.byteLength) {
      buffer.resize(Math.min(MAX_ASSET_BYTES, Math.max(65_536, end, buffer.byteLength * 2)))
    }

    bytes.set(chunk, length)
    verifier?.update(chunk)
    length = end
  }

  if (!length || (exact && exact !== length)) {
    throw new Error('Invalid asset length')
  }

  if (verifier && verifier.digest('hex') !== expected) {
    throw new Error('Asset checksum mismatch')
  }

  return Buffer.from(exact ? buffer : buffer.transferToFixedLength(length))
}

export async function fetchAsset(
  fetchFn: typeof globalThis.fetch,
  url: string,
  options: Pick<RequestInit, 'headers' | 'cache'> & { signal: AbortSignal },
  fallback?: CachedAsset | null
) {
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, options.signal])

  try {
    const response = await fetchFn(url, { ...options, signal })

    if (response.ok) {
      const buffer = await readAssetBody(response)
      const mime = response.headers.get('content-type') || mimeTypeForPath(new URL(url).pathname)

      return { asset: { buffer, mime }, response }
    }

    if (fallback && (response.status === 304 || response.status === 429 || response.status >= 500)) {
      return { asset: fallback, response }
    }

    throw await apiErrorFromResponse(response)
  } finally {
    // 同一源的连接数有限；拒收或重试前必须释放本次传输。
    controller.abort()
  }
}

// 只取 pathname+search 拼回受信 baseUrl，丢弃绝对 URL 的 host，避免 Authorization 外泄。
export function resolveBackendAssetUrl(rawUrl: string, baseUrl?: null | string): string {
  if (!baseUrl) {
    return rawUrl
  }

  const { pathname, search } = new URL(rawUrl, baseUrl)

  return `${baseUrl}${pathname}${search}`
}

export function createAssetDiskCache({ spiritagentHome }: AssetDiskCacheOptions): AssetDiskCache {
  const root = path.resolve(spiritagentHome, 'cache', 'assets')
  const accounts = new Map<string, ReturnType<typeof createAccountAssetCache>>()

  function forAccount(accountId: string) {
    if (!isAccountId(accountId)) {
      throw new Error('Invalid asset cache account')
    }

    let cache = accounts.get(accountId)

    if (!cache) {
      cache = createAccountAssetCache(path.join(root, accountId))
      accounts.set(accountId, cache)
    }

    return cache
  }

  return {
    clear: async accountId => forAccount(accountId).clear(),
    ensureCached: async opts => forAccount(opts.accountId).ensureCached(opts),
    get: async (accountId, rawUrl) => forAccount(accountId).get(rawUrl)
  }
}

function createAccountAssetCache(cacheDir: string) {
  const inFlightDownloads = new Map<
    string,
    { controller: AbortController; promise: Promise<CachedAsset>; options: EnsureAssetOptions }
  >()

  let clearing: Promise<void> | null = null
  let epoch = 0

  const records = createMediaRecords()
  const reads = new Map<string, ReturnType<typeof records.read>>()

  function recordPath(key: string): string {
    return path.join(cacheDir, `${key}.asset`)
  }

  function readCachedEntry(key: string) {
    let read = reads.get(key)

    if (!read) {
      read = records.read(recordPath(key), key).finally(() => reads.delete(key))
      reads.set(key, read)
    }

    return read
  }

  async function get(rawUrl: string): Promise<CachedAsset | null> {
    const readEpoch = epoch
    await clearing

    if (readEpoch !== epoch) {
      return null
    }

    const key = normalizeAssetKey(rawUrl)
    const pending = inFlightDownloads.get(key)
    const asset = pending?.options.reload ? await pending.promise : (await readCachedEntry(key))?.asset

    return readEpoch === epoch ? (asset ?? null) : null
  }

  function clear(): Promise<void> {
    if (clearing) {
      return clearing
    }

    epoch += 1
    const downloads = [...inFlightDownloads.values()]
    inFlightDownloads.clear()

    for (const download of downloads) {
      download.controller.abort(new Error('asset cache cleared'))
    }

    // 旧写入完成后再删目录；新下载等待清理，避免旧任务删除或恢复新账户的文件。
    clearing = (async () => {
      await Promise.allSettled([...reads.values(), ...downloads.map(download => download.promise)])
      records.clear()
      await fsp.rm(cacheDir, { recursive: true, force: true })
    })().finally(() => {
      clearing = null
    })

    return clearing
  }

  async function download(key: string, opts: EnsureAssetOptions, cancellation: AbortSignal): Promise<CachedAsset> {
    const { baseUrl, fetchFn, rawUrl, timeoutMs, token } = opts

    if (!rawUrl) {
      throw new Error('asset url is required')
    }

    const cachedEntry = opts.reload ? null : await readCachedEntry(key)
    const localCached = cachedEntry?.asset ?? null
    cancellation.throwIfAborted()

    if (localCached && opts.preferCache) {
      return localCached
    }

    const targetUrl = resolveBackendAssetUrl(rawUrl, baseUrl)
    // 错误与日志只带路径：签名参数（expires / sig）不得进入日志。
    const assetPath = new URL(rawUrl, 'http://127.0.0.1').pathname
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(timeoutMs)])

    if (token && !baseUrl) {
      throw new Error('Authorization requires a trusted baseUrl')
    }

    const headers: Record<string, string> = {}

    if (token) {
      headers.Authorization = `Bearer ${token}`
    }

    if (cachedEntry?.etag) {
      headers['If-None-Match'] = cachedEntry.etag
    }

    async function request(retry: boolean) {
      signal.throwIfAborted()

      return fetchAsset(
        fetchFn,
        targetUrl,
        { headers, signal, cache: opts.reload || retry ? 'reload' : 'default' },
        localCached
      )
    }

    let downloaded: Awaited<ReturnType<typeof request>>

    // 请求头和正文共享期限，传输或校验失败时绕过 HTTP 缓存重试一次。
    try {
      downloaded = await request(false).catch(async error => {
        if (error instanceof ApiError) {
          throw error
        }

        signal.throwIfAborted()
        await sleep(150)

        return request(true)
      })
    } catch (cause) {
      cancellation.throwIfAborted()

      if (cause instanceof ApiError) {
        if (cause.status === 404 || cause.status === 410) {
          await fsp.rm(recordPath(key), { force: true }).catch(error => {
            console.warn(`[asset-disk-cache] Could not remove deleted asset ${assetPath}:`, error)
          })
        }

        throw cause
      }

      const reason = signal.aborted ? `timed out after ${timeoutMs}ms` : 'interrupted or invalid'

      if (!localCached) {
        throw new Error(`Asset download ${reason}: ${assetPath}`, { cause })
      }

      console.warn(`[asset-disk-cache] Download ${reason} for ${assetPath}; using stale cache`)

      return localCached
    }

    cancellation.throwIfAborted()
    const { asset, response: res } = downloaded

    if (res.status === 304) {
      const tag = res.headers.get('etag')
      const digest = res.headers.get('x-content-sha256')?.toLowerCase()

      if (
        !cachedEntry?.etag ||
        (tag !== null && tag !== cachedEntry.etag) ||
        (digest !== undefined && digest !== cachedEntry.sha256)
      ) {
        throw new Error('Asset validator mismatch')
      }

      return cachedEntry.asset
    }

    if (!res.ok) {
      console.warn(
        `[asset-disk-cache] Remote returned status ${res.status} for ${assetPath}; using stale cache fallback`
      )

      return asset
    }

    try {
      await records.write(recordPath(key), key, asset, () => !cancellation.aborted, res.headers)
    } catch (writeErr) {
      console.warn(`[asset-disk-cache] Could not store new asset ${assetPath}:`, writeErr)
    }

    cancellation.throwIfAborted()

    return asset
  }

  async function ensureCached(opts: EnsureAssetOptions): Promise<CachedAsset> {
    const requestEpoch = epoch
    await clearing

    if (requestEpoch !== epoch) {
      throw new Error('asset cache cleared')
    }

    const key = normalizeAssetKey(opts.rawUrl)

    const pending = inFlightDownloads.get(key)

    if (pending) {
      const previous = pending.options
      const sameAuth = previous.authSessionId === opts.authSessionId && previous.token === opts.token
      const needsRefresh = !previous.reload && (opts.reload || (!opts.preferCache && previous.preferCache))

      if (!sameAuth || needsRefresh) {
        // 同一文件串行写。旧请求的结果只交给原调用者，尤其不能把 401 转给刚续期的会话。
        await Promise.allSettled([pending.promise])

        if (requestEpoch !== epoch) {
          throw new Error('asset cache cleared')
        }

        return ensureCached(opts)
      }

      return pending.promise
    }

    const controller = new AbortController()

    const promise = download(key, opts, controller.signal).finally(() => {
      if (inFlightDownloads.get(key)?.promise === promise) {
        inFlightDownloads.delete(key)
      }
    })

    inFlightDownloads.set(key, { controller, promise, options: opts })

    return promise
  }

  return {
    clear,
    ensureCached,
    get
  }
}
