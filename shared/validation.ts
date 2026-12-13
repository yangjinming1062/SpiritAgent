export function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isTimestampMs(value: unknown): value is number {
  return isCount(value) && value <= 8_640_000_000_000_000
}

export function isDateTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

export function isNullableText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

export function hasText(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

// 结构化克隆可保留数组空位，every 会漏检，落盘后空位则变成 null。
export function validList(value: unknown, valid: (item: unknown) => boolean): value is unknown[] {
  if (!Array.isArray(value)) {
    return false
  }
  for (const item of value) {
    if (!valid(item)) {
      return false
    }
  }
  return true
}
