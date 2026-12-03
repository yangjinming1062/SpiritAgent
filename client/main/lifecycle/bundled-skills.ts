import fs from 'node:fs'
import path from 'node:path'

/** 为独立数据目录补齐随包技能。每份技能完整复制后才可见，已有同名目录归用户所有。 */
export function initializeProfileSkills(home: string, source: string): void {
  const marker = path.join(home, '.bundled-skills-initialized')

  if (fs.existsSync(marker) || fs.existsSync(path.join(home, '.no-bundled-skills'))) {
    return
  }

  const root = path.join(home, 'skills')
  const staging = fs.mkdtempSync(path.join(home, '.skills-'))

  try {
    fs.mkdirSync(root, { recursive: true })

    if (!fs.lstatSync(root).isDirectory()) {
      throw new Error(`Expected a profile skill directory at ${root}`)
    }

    for (const category of fs.readdirSync(source, { withFileTypes: true })) {
      if (!category.isDirectory()) {
        continue
      }

      const from = path.join(source, category.name)
      const to = path.join(root, category.name)

      const existing = fs.lstatSync(to, { throwIfNoEntry: false })

      if (existing && !existing.isDirectory()) {
        continue
      }

      fs.mkdirSync(to, { recursive: true })

      for (const skill of fs.readdirSync(from, { withFileTypes: true })) {
        const target = path.join(to, skill.name)

        if (!skill.isDirectory() || fs.lstatSync(target, { throwIfNoEntry: false })) {
          continue
        }

        const staged = path.join(staging, skill.name)

        fs.cpSync(path.join(from, skill.name), staged, { recursive: true })
        fs.renameSync(staged, target)
      }
    }

    fs.writeFileSync(marker, '')
  } finally {
    fs.rmSync(staging, { force: true, recursive: true })
  }
}
