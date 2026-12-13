import { atom } from 'nanostores'

import type { ApiSchemas } from '../../../../shared/api.generated'

import { captureAuthScope, sharedAccountRead } from './authed-api'
import { log } from './log'
import { requestResource } from './resource-request'
import { registerStorageClearHandler } from './storage'

export type SlashCommandMeta = ApiSchemas['CommandSummary']

// undefined 等待目录，null 加载失败，空数组表示服务器没有注册命令。
export const $slashCommandMeta = atom<readonly SlashCommandMeta[] | undefined | null>(undefined)
const commandName = /^[a-z\u4e00-\u9fff][a-z0-9_\u4e00-\u9fff-]*$/

function validCommands(commands: SlashCommandMeta[]) {
  const seen = new Set<string>()

  return (
    Array.isArray(commands) &&
    commands.every(cmd => {
      if (
        typeof cmd?.requires_confirmation !== 'boolean' ||
        typeof cmd.description !== 'string' ||
        !Array.isArray(cmd.aliases)
      ) {
        return false
      }

      for (const key of [cmd.name, ...cmd.aliases]) {
        if (typeof key !== 'string' || !commandName.test(key) || seen.has(key)) {
          return false
        }

        seen.add(key)
      }

      return true
    })
  )
}

const metadata = sharedAccountRead(async current => {
  $slashCommandMeta.set(undefined)

  try {
    const response = await requestResource('resource_catalog.get_commands')

    if (!validCommands(response?.commands)) {
      throw new Error('Invalid command list')
    }

    if (current()) {
      $slashCommandMeta.set(response.commands)
    }
  } catch (error) {
    if (current()) {
      log.warn('slash-commands', 'Loading command list failed', error)
      $slashCommandMeta.set(null)
    }
  }
})

registerStorageClearHandler(() => {
  metadata.invalidate()
  $slashCommandMeta.set(undefined)
})

export function fetchSlashCommandMeta() {
  if (!$slashCommandMeta.get() && captureAuthScope()) {
    return metadata.read()
  }
}

// 路径、双斜杠和空格后的参数不参与补全。
export function slashQuery(text: string) {
  const token = text.trimStart()

  if (!token.startsWith('/')) {
    return null
  }

  if (token === '/') {
    return ''
  }

  const query = token.slice(1).toLowerCase()

  return commandName.test(query) ? query : null
}

export function parseSlashInput(text: string) {
  const trimmed = text.trim()

  if (!trimmed.startsWith('/')) {
    return null
  }

  const [token, ...args] = trimmed.split(/\s+/)
  const name = slashQuery(token)

  if (!name) {
    return null
  }

  const command = $slashCommandMeta.get()?.find(cmd => cmd.name === name || cmd.aliases.includes(name))

  return { command, name, args }
}

function fuzzyScore(query: string, target: string) {
  const text = target.toLowerCase()

  if (text === query) {
    return 100
  }

  if (text.startsWith(query)) {
    return Math.max(1, 80 - (text.length - query.length) * 2)
  }

  let index = 0,
    previous = -1,
    score = 0

  for (let i = 0; i < text.length && index < query.length; i++) {
    if (text[i] === query[index]) {
      score += i - previous === 1 ? 10 : 4
      previous = i
      index++
    }
  }

  return index === query.length ? score : 0
}

export function fuzzyFilterCommands(commands: readonly SlashCommandMeta[], query: string) {
  if (!query) {
    return commands
  }

  return commands
    .map(cmd => {
      let score = fuzzyScore(query, cmd.description) * 0.5

      for (const key of [cmd.name, ...cmd.aliases]) {
        score = Math.max(score, fuzzyScore(query, key))
      }

      return { cmd, score }
    })
    .filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || a.cmd.name.localeCompare(b.cmd.name))
    .slice(0, 8)
    .map(row => row.cmd)
}
