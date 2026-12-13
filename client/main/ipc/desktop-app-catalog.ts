import log from 'electron-log/main'

import type { DockCatalogSource } from '@ipc/contracts'

import { createSerialQueue } from '../shared/utils'

import { macosCatalogSource } from './macos-app-catalog'
import { windowsCatalogSource } from './windows-app-catalog'
import type { InstalledApplication } from './windows-installed-apps'

export interface CatalogApplication {
  id: string
  launchTarget: string
  target: string
  name: string
  detail: string
  iconPath?: string | null
}

export interface CatalogScan {
  revision: number
  sources: DockCatalogSource[]
  items: CatalogApplication[]
}

export interface DesktopAppCatalog {
  get(): Promise<CatalogScan>
  current(revision: number): CatalogScan | null
  refresh(): Promise<CatalogScan>
  resolve(id: string): CatalogApplication | null
  findPackagedApplication(target: string): Promise<InstalledApplication | null>
  icons(ids: string[]): Promise<Record<string, string | null>>
}

export interface CatalogSource {
  scan(): Promise<Omit<CatalogScan, 'revision'>>
  readIcon(item: CatalogApplication): Promise<string | null>
  iconBatchSize: number
  findPackagedApplication: DesktopAppCatalog['findPackagedApplication']
}

interface CatalogEntry {
  item: CatalogApplication
  icon?: Promise<string | null>
}

export function createDesktopAppCatalog(): DesktopAppCatalog {
  const source = process.platform === 'darwin' ? macosCatalogSource() : windowsCatalogSource()
  const serial = createSerialQueue()
  let entries = new Map<string, CatalogEntry>()
  let cached: CatalogScan | null = null
  let scannedAt = 0

  async function scan(): Promise<CatalogScan> {
    const { items, sources } = await source.scan()
    entries = new Map(items.map(item => [item.id, { item }]))
    scannedAt = performance.now()
    cached = { items, sources, revision: (cached?.revision ?? 0) + 1 }

    return cached
  }

  return {
    get: () => serial(() => (cached && performance.now() - scannedAt < 60_000 ? cached : scan())),
    refresh: () => serial(scan),
    current: revision => (cached?.revision === revision ? cached : null),
    resolve: id => entries.get(id)?.item ?? null,
    findPackagedApplication: source.findPackagedApplication,
    icons: async ids => {
      if (ids.length > 64) {
        throw new Error('一次最多读取 64 个图标。')
      }

      const snapshot = entries
      const unique = [...new Set(ids)]
      const result = new Map<string, string | null>()

      for (let i = 0; i < unique.length && snapshot === entries; i += source.iconBatchSize) {
        await Promise.all(
          unique.slice(i, i + source.iconBatchSize).map(async id => {
            const entry = snapshot.get(id)

            if (entry) {
              entry.icon ??= source.readIcon(entry.item).catch((cause: unknown) => {
                delete entry.icon
                log.warn('[Dock] application icon unavailable', cause)

                return null
              })
              result.set(id, await entry.icon)
            }
          })
        )
      }

      return Object.fromEntries(unique.map(id => [id, snapshot === entries ? (result.get(id) ?? null) : null]))
    }
  }
}
