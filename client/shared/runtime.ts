export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function errorMessage(error: unknown, fallback?: string): string {
  return error instanceof Error ? error.message : (fallback ?? String(error))
}

export function trimOldest<K>(entries: Map<K, unknown> | Set<K>, max: number): void {
  for (const key of entries.keys()) {
    if (entries.size <= max) {
      return
    }

    entries.delete(key)
  }
}

export async function awaitLocalIpc<T>(operation: Promise<T>, timeoutMs = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined

  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('IPC timeout')), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// 只用于本机只读查询或有幂等回执的 IPC。超时不代表对方没有收到。
export async function retryLocalIpc<T>(invoke: () => Promise<T>, current: () => boolean): Promise<T | undefined> {
  const delays = [0, 80, 240]

  for (const [attempt, delay] of delays.entries()) {
    if (delay) {
      await sleep(delay)
    }

    if (!current()) {
      return
    }

    try {
      return await awaitLocalIpc(invoke(), 1500)
    } catch (error) {
      if (attempt === delays.length - 1 && current()) {
        throw error
      }
    }
  }
}
