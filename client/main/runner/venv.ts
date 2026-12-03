import fs from 'node:fs'
import path from 'node:path'

export function installedRunnerPython(home: string, resources: string): null | string {
  const marker = path.join(resources, 'runner-wheel.sha256')

  let digest: string

  try {
    digest = fs.readFileSync(marker, 'utf8').trim()
  } catch {
    return null
  }

  if (!/^[0-9a-f]{64}$/.test(digest)) {
    return null
  }

  const executable = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']

  return path.join(home, 'runner', 'envs', digest, ...executable)
}
