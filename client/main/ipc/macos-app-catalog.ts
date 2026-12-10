import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

import log from 'electron-log/main'

import type { DockCatalogSourceKey } from '@ipc/contracts'

import { desktopMacos } from '../shared/desktop-macos'
import { readMacosApplicationIcon } from '../shared/macos-application-target'

import type { CatalogApplication, CatalogSource } from './desktop-app-catalog'

export function macosCatalogSource(): CatalogSource {
  return {
    async scan() {
      const roots = new Map<DockCatalogSourceKey, string>([
        ['mac-applications', '/Applications'],
        ['mac-system', '/System/Applications'],
        ['mac-user', path.join(os.homedir(), 'Applications')]
      ])

      let timer: ReturnType<typeof setTimeout> | undefined
      const items: CatalogApplication[] = []

      try {
        const results = await Promise.race([
          desktopMacos().scanApplications([...roots.values()]),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('应用目录读取超时。')), 16_000)
          })
        ])

        const sources = [...roots].map(([key, root], index) => {
          const { applications, error } = results[index]

          if (error) {
            log.warn('[Dock] macOS application source scan failed:', root, error)
          }

          for (const { path: target, name } of applications) {
            items.push({
              id: randomUUID(),
              launchTarget: target,
              target,
              name: name || path.basename(target, '.app'),
              detail: path.dirname(target)
            })
          }

          return { key, items: applications.length, ok: error === null }
        })

        items.sort((first, second) => first.name.localeCompare(second.name))

        return { items, sources }
      } finally {
        clearTimeout(timer)
      }
    },
    iconBatchSize: 4,
    readIcon: item => readMacosApplicationIcon(item.target),
    findPackagedApplication: () => Promise.resolve(null)
  }
}
