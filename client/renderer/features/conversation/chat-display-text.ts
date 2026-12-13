import { getStrings } from '@/shared/strings'

import { basename } from './chat-path'

// 编辑时由后端保留文件指令，展示时只显示文件名。
const directive = /^\s*@(file|folder):(.*)$/i
const lineBreak = /\r\n|[\n\r\u2028\u2029]/

export function stripAttachmentDirectives(text: string): string {
  return text
    .split(lineBreak)
    .filter(line => !directive.test(line))
    .join('\n')
}

export function displayUserText(text: string): string {
  if (!text.includes('@')) {
    return text
  }

  const labels = getStrings().chat.attachment

  return text
    .split(lineBreak)
    .map(line => {
      const match = directive.exec(line)

      if (!match) {
        return line
      }

      const label = match[1].toLowerCase() === 'file' ? labels.fileBadge : labels.folderBadge

      return `[${label}] ${basename(match[2])}`
    })
    .join('\n')
}
