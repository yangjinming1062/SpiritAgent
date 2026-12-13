import { stat } from 'node:fs/promises'
import path from 'node:path'

import { shell } from 'electron'

import { isMacosApplicationTarget } from '../../shared/macos-application-target'
import { atomicWriteFile, preserveDamagedFile, readLocalJson } from '../../shared/utils'
import { isPackagedAppTarget, isShellNamespaceTarget } from '../windows-installed-apps'

export interface SavedDockEntry {
  id: string
  target: string
  name: string
}

export type DockSelection = Pick<SavedDockEntry, 'target' | 'name'>

export function fileSelection(target: string): DockSelection {
  return { target, name: path.basename(target, path.extname(target)) }
}

export function targetIdentity(target: string): string {
  if (process.platform === 'darwin') {
    return path.normalize(target)
  }

  if (isShellNamespaceTarget(target)) {
    return target.toLowerCase()
  }

  if (path.extname(target).toLowerCase() === '.lnk') {
    try {
      return path.normalize(shell.readShortcutLink(target).target).toLowerCase()
    } catch {
      // 失效快捷方式保留原路径，仍可显示和修复。
    }
  }

  return isPackagedAppTarget(target) ? target.toLowerCase() : path.normalize(target).toLowerCase()
}

export function sameApplicationTarget(first: string, second: string): boolean {
  if (first === second) {
    return true
  }

  const name = executableAliasName(first)

  if (!name || name !== executableAliasName(second)) {
    return false
  }

  // 同名启动器可能把实际窗口进程放在安装目录的子目录。
  const firstDirectory = `${path.dirname(first)}${path.sep}`
  const secondDirectory = `${path.dirname(second)}${path.sep}`

  return firstDirectory.startsWith(secondDirectory) || secondDirectory.startsWith(firstDirectory)
}

function executableAliasName(identity: string): string | undefined {
  return process.platform !== 'darwin' && path.isAbsolute(identity) && path.extname(identity) === '.exe'
    ? path.basename(identity)
    : undefined
}

// 同一程序可能有多个启动路径。仅在同名可执行文件中再核对父子目录。
export class ApplicationIndex<T> {
  readonly targets = new Map<string, T>()
  private aliases = new Map<string, Set<string>>()

  set(identity: string, value: T): void {
    this.targets.set(identity, value)
    const name = executableAliasName(identity)

    if (name) {
      const group = this.aliases.get(name) ?? new Set<string>()
      group.add(identity)
      this.aliases.set(name, group)
    }
  }

  delete(identity: string): void {
    this.targets.delete(identity)
    const name = executableAliasName(identity)

    if (name) {
      const group = this.aliases.get(name)
      group?.delete(identity)

      if (!group?.size) {
        this.aliases.delete(name)
      }
    }
  }

  matching(identity: string): T[] {
    const name = executableAliasName(identity)

    if (!name) {
      const item = this.targets.get(identity)

      return item === undefined ? [] : [item]
    }

    const matches: T[] = []

    for (const key of this.aliases.get(name) ?? []) {
      if (sameApplicationTarget(identity, key)) {
        matches.push(this.targets.get(key)!)
      }
    }

    return matches
  }

  find(identity: string): T | undefined {
    return this.targets.get(identity) ?? (executableAliasName(identity) ? this.matching(identity)[0] : undefined)
  }
}

function isSavedEntry(raw: unknown): raw is SavedDockEntry {
  if (!raw || typeof raw !== 'object') {
    return false
  }

  const item = raw as Partial<SavedDockEntry>

  return (
    typeof item.id === 'string' &&
    !!item.id.trim() &&
    typeof item.name === 'string' &&
    typeof item.target === 'string' &&
    (process.platform === 'darwin'
      ? isMacosApplicationTarget(item.target)
      : isPackagedAppTarget(item.target) ||
        isShellNamespaceTarget(item.target) ||
        (path.isAbsolute(item.target) && ['.exe', '.lnk'].includes(path.extname(item.target).toLowerCase())))
  )
}

export async function validateFileTarget(target: string): Promise<void> {
  if (!path.isAbsolute(target) || !['.exe', '.lnk'].includes(path.extname(target).toLowerCase())) {
    throw new Error('请选择程序或程序快捷方式。')
  }

  if (!(await stat(target)).isFile()) {
    throw new Error('程序路径不是文件。')
  }

  if (path.extname(target).toLowerCase() === '.lnk') {
    const shortcut = shell.readShortcutLink(target)

    if (path.extname(shortcut.target).toLowerCase() !== '.exe' || !(await stat(shortcut.target)).isFile()) {
      throw new Error('快捷方式没有指向可用程序。')
    }
  }
}

export function loadSavedEntries(userData: string): { entries: SavedDockEntry[]; pinnedError: boolean } {
  const entries: SavedDockEntry[] = []

  try {
    const saved = readLocalJson(path.join(userData, 'desktop-dock.json'))

    if (saved === undefined) {
      return { entries, pinnedError: false }
    }

    if (!saved || typeof saved !== 'object' || !('entries' in saved) || !Array.isArray(saved.entries)) {
      return { entries, pinnedError: true }
    }

    const ids = new Set<string>()

    for (const entry of saved.entries) {
      if (isSavedEntry(entry) && !ids.has(entry.id)) {
        entries.push(entry)
        ids.add(entry.id)
      }
    }

    return { entries, pinnedError: entries.length !== saved.entries.length }
  } catch {
    return { entries, pinnedError: true }
  }
}

export async function saveEntries(userData: string, entries: SavedDockEntry[], pinnedError: boolean): Promise<void> {
  const file = path.join(userData, 'desktop-dock.json')

  if (pinnedError) {
    await preserveDamagedFile(file)
  }

  await atomicWriteFile(file, JSON.stringify({ entries }))
}
