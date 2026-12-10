import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { sleep } from '@runtime'

import { apiErrorFromResponse } from '../../../shared/api'
import { isRecord } from '../../../shared/is-record'
import { mimeTypeForPath } from '../shared/mime'
import { atomicWriteFile, isAccountId } from '../shared/utils'

interface AssetMeta {
  etag?: string
  key: string
  mime: string
  size: number
}

const HEADER_PREFIX_BYTES = 4

export interface CachedAsset {
  buffer: Buffer
  mime: string
}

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
  /** 未登录账户读取公共资产时为空。 */
  token?: string
}

export interface AssetDiskCache {
  clear: (accountId: string) => Promise<void>
  ensureCached: (opts: EnsureAssetOptions & { accountId: string }) => Promise<CachedAsset>
  get: (accountId: string, rawUrl: string) => Promise<CachedAsset | null>
}

function normalizeAssetKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1:8000')
    const { searchParams } = parsed

    searchParams.delete('expires')
    searchParams.delete('sig')
    searchParams.sort()
    const query = searchParams.toString()

    return crypto.hash('sha1', `${parsed.host}${parsed.pathname}${query ? `?${query}` : ''}`)
  } catch {
    return crypto.hash('sha1', String(rawUrl))
  }
}

function parseMeta(raw: string, key: string, size: number): AssetMeta | null {
  const meta: unknown = JSON.parse(raw)

  if (
    !isRecord(meta) ||
    meta.key !== key ||
    !size ||
    meta.size !== size ||
    typeof meta.mime !== 'string' ||
    !meta.mime ||
    (meta.etag !== undefined && typeof meta.etag !== 'string')
  ) {
    return null
  }

  return { key, size, mime: meta.mime, etag: meta.etag }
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
    { controller: AbortController; promise: Promise<CachedAsset>; reload: boolean }
  >()

  let clearing: Promise<void> | null = null
  let epoch = 0

  async function ensureDir(): Promise<void> {
    await fsp.mkdir(cacheDir, { recursive: true })
  }

  function recordPath(key: string): string {
    return path.join(cacheDir, `${key}.asset`)
  }

  async function readCachedEntry(key: string): Promise<{ asset: CachedAsset; etag?: string } | null> {
    try {
      const record = await fsp.readFile(recordPath(key))

      if (record.byteLength <= HEADER_PREFIX_BYTES) {
        return null
      }

      const offset = HEADER_PREFIX_BYTES + record.readUInt32BE(0)

      if (offset >= record.byteLength) {
        return null
      }

      const buffer = record.subarray(offset)
      const meta = parseMeta(record.toString('utf8', HEADER_PREFIX_BYTES, offset), key, buffer.byteLength)

      return meta ? { asset: { buffer, mime: meta.mime }, etag: meta.etag } : null
    } catch {
      return null
    }
  }

  async function get(rawUrl: string): Promise<CachedAsset | null> {
    const readEpoch = epoch
    await clearing
    const entry = await readCachedEntry(normalizeAssetKey(rawUrl))

    return readEpoch === epoch ? (entry?.asset ?? null) : null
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
      await Promise.allSettled(downloads.map(download => download.promise))
      await fsp.rm(cacheDir, { recursive: true, force: true })
      await ensureDir()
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

    // 请求头和正文共享总期限；传输中断最多重试一次，取消和超时不重试。
    async function executeDownload(): Promise<{ body: Buffer | null; response: Response }> {
      const headers: Record<string, string> = {}

      if (token) {
        if (!baseUrl) {
          throw new Error('Authorization requires a trusted baseUrl; refusing to send token to arbitrary URL')
        }

        headers.Authorization = `Bearer ${token}`
      }

      const cachedEtag = cachedEntry?.etag

      if (cachedEtag) {
        headers['If-None-Match'] = cachedEtag
      }

      const request = async (): Promise<{ body: Buffer | null; response: Response }> => {
        const response = await fetchFn(targetUrl, { headers, signal, cache: opts.reload ? 'reload' : 'default' })

        if (!response.ok) {
          return { body: null, response }
        }

        const body = Buffer.from(await response.arrayBuffer())

        if (body.byteLength <= 0) {
          throw new Error(`empty asset body: ${assetPath}`)
        }

        return { body, response }
      }

      try {
        return await request()
      } catch {
        signal.throwIfAborted()
        await sleep(150)
        signal.throwIfAborted()

        return request()
      }
    }

    // 网络或正文读取失败时可使用最近一次成功写入的本地记录。
    const serveStaleOrThrow = (err: unknown, label: string): CachedAsset => {
      cancellation.throwIfAborted()

      if (localCached) {
        console.warn(`[asset-disk-cache] ${label} for ${assetPath}; serving local stale cache fallback:`, err)

        return localCached
      }

      throw err
    }

    let res: Response
    let body: Buffer | null

    try {
      const downloaded = await executeDownload()
      res = downloaded.response
      body = downloaded.body
    } catch (networkErr) {
      return serveStaleOrThrow(
        new Error(
          signal.aborted
            ? `Asset download timed out after ${timeoutMs}ms: ${assetPath}`
            : `Asset download interrupted: ${assetPath}`,
          { cause: networkErr }
        ),
        'Download failed'
      )
    }

    cancellation.throwIfAborted()

    if (res.status === 304 && localCached) {
      return localCached
    }

    if (!res.ok) {
      if (res.status === 404 || res.status === 410) {
        await fsp.rm(recordPath(key), { force: true }).catch(error => {
          console.warn(`[asset-disk-cache] Could not remove deleted asset ${assetPath}:`, error)
        })
      }

      if (!localCached || (res.status !== 429 && res.status < 500)) {
        throw await apiErrorFromResponse(res)
      }

      await res.body?.cancel().catch(error => {
        console.warn(`[asset-disk-cache] Could not release response for ${assetPath}:`, error)
      })
      cancellation.throwIfAborted()
      console.warn(
        `[asset-disk-cache] Remote returned status ${res.status} for ${assetPath}; using stale cache fallback`
      )

      return localCached
    }

    const mime = res.headers.get('content-type') || mimeTypeForPath(rawUrl)
    const hash = res.headers.get('x-content-sha256')
    const etag = res.headers.get('etag') || (hash ? `"${hash}"` : undefined)

    if (!body) {
      throw new Error(`empty asset body: ${assetPath}`)
    }

    cancellation.throwIfAborted()

    try {
      const meta: AssetMeta = { etag, key, mime, size: body.byteLength }
      const header = Buffer.from(JSON.stringify(meta))
      const prefix = Buffer.allocUnsafe(HEADER_PREFIX_BYTES)
      prefix.writeUInt32BE(header.byteLength)
      // 一次重命名发布头与正文，分块写入避免复制整段媒体。
      await atomicWriteFile(recordPath(key), [prefix, header, body], () => !cancellation.aborted)
    } catch (writeErr) {
      console.warn(`[asset-disk-cache] Could not store new asset ${assetPath}:`, writeErr)
    }

    cancellation.throwIfAborted()

    return {
      buffer: body,
      mime
    }
  }

  async function ensureCached(opts: EnsureAssetOptions): Promise<CachedAsset> {
    const requestEpoch = epoch
    await clearing

    if (requestEpoch !== epoch) {
      throw new Error('asset cache cleared')
    }

    const raw = String(opts?.rawUrl || '')
    const key = normalizeAssetKey(raw)

    const pending = inFlightDownloads.get(key)

    if (pending) {
      if (opts.reload && !pending.reload) {
        // 等旧写入结束再替换缓存，重试不能复用旧字节或被旧请求覆盖。
        await pending.promise.catch(() => {})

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

    inFlightDownloads.set(key, { controller, promise, reload: Boolean(opts.reload) })

    return await promise
  }

  return {
    clear,
    ensureCached,
    get
  }
}
