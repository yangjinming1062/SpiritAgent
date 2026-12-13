import { isRecord } from './is-record'
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

// Runner 的 JsonValue 在第 255 层拒绝递归。数组空位会被 JSON 编码成 null，不能冒充有效值。
export function isJsonValue(value: unknown): value is JsonValue {
  const ancestors = new Set<object>()
  function valid(item: unknown): boolean {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') {
      return true
    }
    if (typeof item === 'number') {
      return Number.isFinite(item)
    }
    if (typeof item !== 'object' || ancestors.size >= 255 || ancestors.has(item)) {
      return false
    }
    ancestors.add(item)
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index++) {
        if (!Object.hasOwn(item, index) || !valid(item[index])) {
          return false
        }
      }
    } else {
      const prototype = Object.getPrototypeOf(item)
      if (prototype !== Object.prototype && prototype !== null) {
        return false
      }
      for (const key in item) {
        if (Object.hasOwn(item, key) && !valid((item as Record<string, unknown>)[key])) {
          return false
        }
      }
    }
    ancestors.delete(item)
    return true
  }
  return valid(value)
}

export interface BusinessError {
  code: string
  message: string
  details: unknown
  request_id: string
}

function readBusinessError(value: unknown): BusinessError | null {
  if (
    !isRecord(value) ||
    typeof value.code !== 'string' ||
    typeof value.message !== 'string' ||
    typeof value.request_id !== 'string'
  ) {
    return null
  }
  return { code: value.code, message: value.message, details: value.details, request_id: value.request_id }
}

export function readHttpError(value: unknown): BusinessError | null {
  return isRecord(value) ? readBusinessError(value.error) : null
}

export class ApiError extends Error {
  readonly retryAfterMs?: number

  constructor(
    readonly status: number | null,
    readonly business: BusinessError,
    options?: ErrorOptions & { retryAfterMs?: number }
  ) {
    super(business.message, options)
    this.name = 'ApiError'
    this.retryAfterMs = options?.retryAfterMs
  }

  get code(): string {
    return this.business.code
  }
  get isNetwork(): boolean {
    return this.status === null && ['network_error', 'timeout'].includes(this.code)
  }
  get isServerError(): boolean {
    return this.status !== null && this.status >= 500
  }
  get isLoginExpired(): boolean {
    return this.status === 401 && this.code === 'unauthenticated'
  }
}
