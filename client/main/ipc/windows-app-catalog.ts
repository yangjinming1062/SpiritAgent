import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setImmediate } from 'node:timers/promises'

import { shell } from 'electron'
import log from 'electron-log/main'

import type { DockCatalogSource, DockCatalogSourceKey } from '@ipc/contracts'

import type { CatalogApplication, CatalogScan, CatalogSource } from './desktop-app-catalog'
import { readWindowsApplicationIcon } from './windows-application-icon'
import { type InstalledApplication, readRegisteredApplications, readShellApplications } from './windows-installed-apps'

const MAX_DEPTH = 4
const MAX_SHORTCUTS = 1000
const CACHE_TTL_MS = 60_000

function userAppData(): string {
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
}

function systemData(): string {
  return process.env.ProgramData || 'C:\\ProgramData'
}

function homeDir(): string {
  return process.env.USERPROFILE || os.homedir()
}

// 扫描顺序即去重优先级：用户开始菜单优先于 All Users，用户桌面优先于 OneDrive 重定向后的桌面。
function sourceRoots(): { key: DockCatalogSourceKey; dir: string }[] {
  const startMenu = ['Microsoft', 'Windows', 'Start Menu', 'Programs']
  const desktopUser = path.join(homeDir(), 'Desktop')
  const oneDrive = process.env.OneDrive ? path.join(process.env.OneDrive, 'Desktop') : ''

  const roots: { key: DockCatalogSourceKey; dir: string }[] = [
    { key: 'start-user', dir: path.join(userAppData(), ...startMenu) },
    { key: 'start-all', dir: path.join(systemData(), ...startMenu) },
    { key: 'desktop-user', dir: desktopUser },
    {
      key: 'desktop-onedrive',
      dir: oneDrive && path.resolve(oneDrive) !== path.resolve(desktopUser) ? oneDrive : ''
    },
    {
      key: 'desktop-public',
      dir: path.join(process.env.PUBLIC || path.join(path.dirname(homeDir()), 'Public'), 'Desktop')
    }
  ]

  return roots.filter(root => Boolean(root.dir))
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function toShortcut(file: string, rootDir: string, target: string): CatalogApplication | null {
  const name = path.basename(file, path.extname(file))

  if (!name) {
    return null
  }

  const folder = path.relative(rootDir, path.dirname(file)).split(path.sep).join(' / ')

  return {
    id: randomUUID(),
    launchTarget: file,
    target,
    name,
    detail: [folder && folder !== '.' ? folder : '', path.basename(target)].filter(Boolean).join(' · ')
  }
}

// 安装、卸载与更新操作入口不是可长期固定的程序。
function isInstallationEntry(name: string, target: string): boolean {
  const executable = path.basename(target).toLowerCase()

  return (
    executable === 'msiexec.exe' ||
    /^(unins\d*|uninstall|unwise|卸载|移除)/.test(executable) ||
    /^(install|uninstall|卸载|移除|安装)/.test(name.trim().toLowerCase())
  )
}

async function scanShortcuts(
  dir: string,
  report: DockCatalogSource,
  available: number,
  checks: Map<string, Promise<boolean>>,
  collected: CatalogApplication[]
) {
  const files: string[] = []

  function failed(error: unknown) {
    if (report.ok) {
      log.warn(`[Dock] ${report.key} shortcut scan incomplete`, error)
      report.ok = false
    }
  }

  async function visit(folder: string, depth: number): Promise<void> {
    let entries: Dirent[]

    try {
      entries = await fs.readdir(folder, { withFileTypes: true })
    } catch (error) {
      if (!missing(error)) {
        failed(error)
      }

      return
    }

    for (const entry of entries) {
      if (entry.isDirectory() && depth < MAX_DEPTH) {
        await visit(path.join(folder, entry.name), depth + 1)
      } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.lnk') {
        if (files.length === available) {
          failed('Shortcut scan limit reached')

          return
        }

        files.push(path.join(folder, entry.name))
      }
    }
  }

  async function inspect(file: string) {
    try {
      const { target, args } = shell.readShortcutLink(file)

      if (
        !path.isAbsolute(target) ||
        path.extname(target).toLowerCase() !== '.exe' ||
        (args?.trim() && path.basename(target).toLowerCase() === 'explorer.exe')
      ) {
        return null
      }

      let check = checks.get(target)

      if (!check) {
        check = fs.stat(target).then(stat => stat.isFile())
        checks.set(target, check)
      }

      return (await check) ? toShortcut(file, dir, target) : null
    } catch (error) {
      if (!missing(error)) {
        failed(error)
      }

      return null
    }
  }

  await visit(dir, 0)
  // 外壳读取是同步的。分批让出主线程，按来源顺序收集结果。
  const batch = 16

  for (let i = 0; i < files.length; i += batch) {
    if (i) {
      await setImmediate()
    }

    for (const item of await Promise.all(files.slice(i, i + batch).map(inspect))) {
      if (item) {
        report.items++
        collected.push(item)
      }
    }
  }

  return files.length
}

async function loadShellApplications() {
  const result = await readShellApplications()
  const byTarget = new Map<string, InstalledApplication>()

  for (const item of result.items) {
    const key = item.target.toLowerCase()

    if (!byTarget.has(key)) {
      byTarget.set(key, item)
    }
  }

  return { ...result, byTarget, expiresAt: performance.now() + CACHE_TTL_MS }
}

export function windowsCatalogSource(): CatalogSource {
  let cached: Awaited<ReturnType<typeof loadShellApplications>> | undefined
  let loading: ReturnType<typeof loadShellApplications> | undefined

  async function getShellApplications(force = false) {
    if (!loading && !force && cached && cached.expiresAt > performance.now()) {
      return cached
    }

    cached = undefined
    loading ??= loadShellApplications()
      .then(result => (cached = result))
      .finally(() => {
        loading = undefined
      })

    return loading
  }

  async function scan(): Promise<Omit<CatalogScan, 'revision'>> {
    const sources: DockCatalogSource[] = []
    const collected: CatalogApplication[] = []
    const installed = Promise.allSettled([readRegisteredApplications(), getShellApplications(true)])
    const checks = new Map<string, Promise<boolean>>()
    let available = MAX_SHORTCUTS

    for (const { dir, key } of sourceRoots()) {
      const report = { key, items: 0, ok: true }
      available -= await scanShortcuts(dir, report, available, checks, collected)
      sources.push(report)
    }

    const installedResults = await installed

    for (const [index, key] of (['app-paths', 'apps-folder'] as const).entries()) {
      const result = installedResults[index]

      if (result.status === 'rejected') {
        log.warn(`[Dock] ${key} application discovery failed:`, result.reason)
        sources.push({ key, items: 0, ok: false })

        continue
      }

      const { items, ok } = result.value
      sources.push({ key, items: items.length, ok })

      for (const item of items) {
        collected.push({ ...item, id: randomUUID(), launchTarget: item.target })
      }
    }

    const items: CatalogApplication[] = []
    const seen = new Set<string>()

    for (const item of collected) {
      if (isInstallationEntry(item.name, item.target)) {
        continue
      }

      const key = item.target.toLowerCase()

      if (!seen.has(key)) {
        seen.add(key)
        items.push(item)
      }
    }

    return { items, sources }
  }

  return {
    scan,
    iconBatchSize: 64,
    readIcon: item => readWindowsApplicationIcon(item.launchTarget, item.iconPath),
    findPackagedApplication: async target => (await getShellApplications()).byTarget.get(target.toLowerCase()) ?? null
  }
}
