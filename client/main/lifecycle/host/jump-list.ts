import type { DesktopJumpListTask, DesktopJumpListTaskReference } from '../../shared/desktop-jump-list'

const JUMP_LIST_SUFFIX = '.customdestinations-ms'

export function isValidJumpListTaskReference(value: unknown): value is DesktopJumpListTaskReference {
  if (!value || typeof value !== 'object') {
    return false
  }

  const { id, sourceName } = value as Partial<DesktopJumpListTaskReference>

  return (
    typeof id === 'string' &&
    id.length === 16 &&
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
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Desktop helper returned invalid Jump List tasks')
  }

  const tasks = (value as { tasks?: unknown }).tasks

  if (!Array.isArray(tasks) || tasks.length > 64) {
    throw new Error('Desktop helper returned invalid Jump List task count')
  }

  return tasks.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Desktop helper returned invalid Jump List task')
    }

    const { title, description, iconPath, iconIndex } = raw as Partial<DesktopJumpListTask>

    if (
      !isValidJumpListTaskReference(raw) ||
      typeof title !== 'string' ||
      title.length < 1 ||
      title.length > 255 ||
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

export function isValidJumpListTarget(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 32_768
}
