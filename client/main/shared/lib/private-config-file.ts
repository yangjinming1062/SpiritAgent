import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import log from 'electron-log/main'

const exec = promisify(execFile)

// macOS 的 bsdtar 能完整复制 ACL，包括原文件从上级目录继承的条目。
const COPY_MACOS_CONFIG = '/usr/bin/tar --acls -chf - -C "$1" -- "$2" | /usr/bin/tar --acls -xpf - -C "$3"'

// Windows PowerShell 5.1 的 FileStream 可在创建时指定 DACL。File.Replace 保留已有配置的访问控制。
const WINDOWS_WRITE = `
$ErrorActionPreference = 'Stop'
$target = $env:SPIRITAGENT_CONFIG_TARGET
$temp = $env:SPIRITAGENT_CONFIG_TEMP
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
$stream = [IO.FileStream]::new($temp, 'CreateNew', [Security.AccessControl.FileSystemRights]::Write, 'None', 4096, 'None', $acl)
try {
  [Console]::OpenStandardInput().CopyTo($stream)
  $stream.Flush($true)
} finally {
  $stream.Dispose()
}
if ([IO.File]::Exists($target)) {
  [IO.File]::Replace($temp, $target, [System.Management.Automation.Language.NullString]::Value)
} else {
  [IO.File]::Move($temp, $target)
}`

async function writeWindowsConfig(target: string, temporary: string, content: string): Promise<void> {
  const powershell = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )

  const task = exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_WRITE], {
    env: { ...process.env, SPIRITAGENT_CONFIG_TARGET: target, SPIRITAGENT_CONFIG_TEMP: temporary },
    timeout: 15_000,
    windowsHide: true
  })

  // 原始 UTF-8 走 stdin，命令行与错误日志只包含固定脚本。
  task.child.stdin?.on('error', () => {})
  task.child.stdin?.end(content)
  await task
}

export async function writePrivateConfig(target: string, content: string): Promise<void> {
  const parent = path.dirname(target)
  await fs.mkdir(parent, { recursive: true })
  const directory = await fs.mkdtemp(path.join(parent, '.desktop-settings-'))
  const name = path.basename(target)
  const temporary = path.join(directory, name)

  try {
    if (process.platform === 'win32') {
      await writeWindowsConfig(target, temporary, content)

      return
    }

    const existing = await fs.stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error
      }

      return undefined
    })

    if (existing && !existing.isFile()) {
      throw new Error('Desktop settings must be a regular file')
    }

    const mode = (existing?.mode ?? 0o600) & 0o600
    const copyAccess = process.platform === 'darwin' && existing !== undefined

    if (process.platform === 'darwin') {
      // 共享目录可能给子目录授予可继承的 ACL。先封闭临时目录，再复制原文件的 ACL。
      await exec('/bin/chmod', ['-N', directory], { timeout: 5000 })

      if (copyAccess) {
        await exec('/bin/bash', ['-o', 'pipefail', '-c', COPY_MACOS_CONFIG, 'copy-config', parent, name, directory], {
          timeout: 5000
        })
        await fs.chmod(temporary, 0o600)
      }
    }

    const file = await fs.open(temporary, copyAccess ? 'w' : 'wx', mode)

    try {
      await file.chmod(mode)
      await file.writeFile(content)
      await file.sync()
    } finally {
      await file.close()
    }

    await fs.rename(temporary, target)
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(error => {
      log.warn('[runner-config] could not clean up the temporary directory:', error)
    })
  }
}
