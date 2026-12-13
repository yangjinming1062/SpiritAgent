import type { DesktopAccount } from './ipc/desktop-presentation'

export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

// 后端不同的同名账户在窗口、键盘导航和托盘中使用同一标识。
export function labelAccounts(accounts: DesktopAccount[]) {
  const counts = new Map<string, number>()

  for (const { username } of accounts) {
    counts.set(username, (counts.get(username) ?? 0) + 1)
  }

  return accounts.map(account => {
    const { username, baseUrl } = account
    const detail = counts.get(username) === 1 ? null : baseUrl

    return { ...account, detail, label: detail ? `${username} (${detail})` : username }
  })
}
