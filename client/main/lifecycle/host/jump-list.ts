import { isRecord } from '../../../../shared/is-record'
import type { DesktopJumpListTask, DesktopJumpListTaskReference } from '../../shared/desktop-jump-list'

const JUMP_LIST_SUFFIX = '.customdestinations-ms'

export function isValidJumpListTaskReference(value: unknown): value is DesktopJumpListTaskReference {
  if (!isRecord(value)) {
    return false
  }

  const { id, sourceName } = value

  return (
    typeof id === 'string' &&
    /^[0-9a-f]{16}$/.test(id) &&
    typeof sourceName === 'string' &&
    sourceName.length > JUMP_LIST_SUFFIX.length &&
    sourceName.length <= 255 &&
    sourceName.toLowerCase().endsWith(JUMP_LIST_SUFFIX) &&
    !/[\\/:]/.test(sourceName) &&
    !sourceName.includes('\0')
  )
}

export function parseJumpListTasks(value: unknown): DesktopJumpListTask[] {
  const tasks = isRecord(value) ? value.tasks : undefined

  if (!Array.isArray(tasks) || tasks.length > 64) {
    throw new Error('Desktop helper returned invalid Jump List task count')
  }

  const seen = new Set<string>()

  return tasks.map((raw: unknown) => {
    if (!isRecord(raw)) {
      throw new Error('Desktop helper returned invalid Jump List task')
    }

    const { title, description, iconPath, iconIndex } = raw

    if (
      !isValidJumpListTaskReference(raw) ||
      typeof title !== 'string' ||
      title.length > 255 ||
      !title.trim() ||
      typeof description !== 'string' ||
      description.length > 2048 ||
      typeof iconPath !== 'string' ||
      iconPath.length > 32_768 ||
      typeof iconIndex !== 'number' ||
      !Number.isInteger(iconIndex) ||
      iconIndex < -2_147_483_648 ||
      iconIndex > 2_147_483_647
    ) {
      throw new Error('Desktop helper returned invalid Jump List task fields')
    }

    if (seen.has(raw.id)) {
      throw new Error('Desktop helper returned duplicate Jump List tasks')
    }

    seen.add(raw.id)

    return {
      id: raw.id,
      sourceName: raw.sourceName,
      title,
      description,
      iconPath,
      iconIndex
    }
  })
}
