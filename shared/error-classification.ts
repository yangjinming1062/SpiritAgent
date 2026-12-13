import { ApiError } from './errors'

// 桌面与手机共用分类。先看状态码和业务码，再识别没有结构化信息的传输错误。
export type ErrorKind = 'network' | 'rate_limited' | 'provider' | 'server' | 'unauthorized' | 'unknown'

const PROVIDER_CODES = new Set(['provider_auth', 'provider_unavailable', 'unavailable'])

const RATE_LIMIT_CODES = new Set([
  'rate_limit',
  'rate_limit_exceeded',
  'resource_exhausted',
  'insufficient_quota',
  'insufficient_credits'
])

function classifyStructured(error: unknown): ErrorKind | null {
  if (!(error instanceof ApiError)) {
    return null
  }

  const code = error.code

  if (code === 'cancelled') {
    return 'unknown'
  }

  if (code === 'unauthenticated') {
    return 'unauthorized'
  }

  if (error.status === 429 || RATE_LIMIT_CODES.has(code)) {
    return 'rate_limited'
  }

  if (PROVIDER_CODES.has(code)) {
    return 'provider'
  }

  if (error.isNetwork || error.status === 408) {
    return 'network'
  }

  if (error.isServerError) {
    return 'server'
  }

  return null
}

function classifyMessage(message: string): ErrorKind {
  if (
    /^offline$|failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(message) ||
    /econnrefused|err_internet_disconnected|err_timed_out|请求超时|无法连接/i.test(message)
  ) {
    return 'network'
  }

  if (/\b429\b|quota|rate.?limit|额度|配额|too many requests/i.test(message)) {
    return 'rate_limited'
  }

  if (/provider|supplier|api.?key|invalid_api_key|未配置|供应商|模型卡片|incorrect api key/i.test(message)) {
    return 'provider'
  }

  if (/traceback|internal server|exception|请求失败（5\d\d）|internal_error/i.test(message)) {
    return 'server'
  }

  if (/\b401\b|unauthenticated|登录已失效|登录状态/i.test(message)) {
    return 'unauthorized'
  }

  return 'unknown'
}

function errorMessageText(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }

  if (typeof error === 'string') {
    return error
  }

  return ''
}

export function classifyError(error: unknown): ErrorKind {
  return classifyStructured(error) ?? classifyMessage(errorMessageText(error))
}
