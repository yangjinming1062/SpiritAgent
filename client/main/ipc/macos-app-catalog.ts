import { randomUUID } from 'node:crypto'
import type { Dirent } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import log from 'electron-log/main'

import type { DockCatalogSource, DockCatalogSourceKey } from '@ipc/contracts'

import { desktopMacos } from '../shared/desktop-macos'
import type { MacosApplicationInfo } from '../shared/desktop-macos'

import type { CatalogApplication, CatalogScan, CatalogSource } from './desktop-app-catalog'
import { isCompleteMacosBundle, isMacosApplicationTarget, readMacosApplicationIcon } from './macos-application-target'

const MAX_APPLICATIONS = 1000
const MAX_DEPTH = 2
const SCAN_BUDGET_MS = 15_000

function sourceRoots(): { key: DockCatalogSourceKey; dir: string }[] {
  return [
    { key: 'mac-applications', dir: '/Applications' },
    { key: 'mac-system', dir: '/System/Applications' },
    { key: 'mac-user', dir: path.join(os.homedir(), 'Applications') }
  ]
}

export function macosCatalogSource(): CatalogSource {
  async function scan(): Promise<Omit<CatalogScan, 'revision'>> {
    const deadline = Date.now() + SCAN_BUDGET_MS
    const seen = new Set<string>()
    const items: CatalogApplication[] = []
    const sources: DockCatalogSource[] = []
    let remaining = MAX_APPLICATIONS

    const withinBudget = async <T>(task: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined

      try {
        return await Promise.race([
          task,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('应用目录读取超时。')), Math.max(1, deadline - Date.now()))
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }

    for (const root of sourceRoots()) {
      const candidates: string[] = []
      let ok = true

      const collect = async (directory: string, depth: number): Promise<void> => {
        if (Date.now() >= deadline || remaining <= 0) {
          ok = false

          return
        }

        let children: Dirent[]

        try {
          children = await withinBudget(fs.readdir(directory, { withFileTypes: true }))
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
            ok = false
            log.warn('[Dock] macOS application source read failed:', directory, cause)
          }

          return
        }

        for (const child of children) {
          if (Date.now() >= deadline || remaining <= 0) {
            ok = false

            break
          }

          if (child.name.startsWith('.')) {
            continue
          }

          const target = path.join(directory, child.name)

          if (isMacosApplicationTarget(target) && (child.isDirectory() || child.isSymbolicLink())) {
            remaining -= 1

            try {
              const canonical = await withinBudget(fs.realpath(target))

              if (
                isMacosApplicationTarget(canonical) &&
                !seen.has(canonical) &&
                (await withinBudget(isCompleteMacosBundle(canonical)))
              ) {
                seen.add(canonical)
                candidates.push(canonical)
              }
            } catch (cause) {
              // 已卸载或不完整的 Bundle 不进入目录；权限失败保留来源失败状态。
              if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
                ok = false
                log.warn('[Dock] macOS application verification failed:', target, cause)
              }
            }
          } else if (child.isDirectory() && depth < MAX_DEPTH) {
            await collect(target, depth + 1)
          }
        }
      }

      await collect(root.dir, 0)
      const before = items.length

      const append = (applications: MacosApplicationInfo[], allowed: Set<string>): void => {
        for (const application of applications) {
          if (allowed.has(application.path)) {
            items.push({
              id: randomUUID(),
              launchTarget: application.path,
              target: application.path,
              name: application.name || path.basename(application.path, '.app'),
              detail: path.dirname(application.path)
            })
          }
        }
      }

      for (let index = 0; index < candidates.length; index += 32) {
        if (Date.now() >= deadline) {
          ok = false

          break
        }

        const batch = candidates.slice(index, index + 32)

        try {
          const applications = await withinBudget(desktopMacos().applicationInfo(batch, false))
          append(applications, new Set(batch))
        } catch (cause) {
          ok = false
          log.warn('[Dock] macOS application metadata failed:', root.dir, cause)

          // 单个损坏 Bundle 不应使同批其他应用从目录消失。
          for (const target of batch) {
            if (Date.now() >= deadline) {
              break
            }

            try {
              append(await withinBudget(desktopMacos().applicationInfo([target], false)), new Set([target]))
            } catch (error) {
              log.warn('[Dock] macOS application metadata failed:', target, error)
            }
          }
        }
      }

      sources.push({ key: root.key, items: items.length - before, ok })
    }

    items.sort((first, second) => first.name.localeCompare(second.name))

    return { items, sources }
  }

  return {
    scan,
    iconBatchSize: 4,
    readIcon: item => readMacosApplicationIcon(item.target),
    findPackagedApplication: () => Promise.resolve(null)
  }
}
