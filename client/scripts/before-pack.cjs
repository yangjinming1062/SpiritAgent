'use strict'

const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { buildDesktopMacos, macosArchFromBuilder } = require('./build-desktop-macos.cjs')
const { checkDistBuilt } = require('./assert-dist-built.cjs')
const { buildDesktopHost, targets, windowsArchFromBuilder } = require('./build-desktop-host.cjs')

function cleanStaleAppOutDir(appOutDir) {
  if (!appOutDir || typeof appOutDir !== 'string') {
    return false
  }
  if (!fs.existsSync(appOutDir)) {
    return false
  }
  // 半成品目录会阻断 electron-builder 下次暂存；Windows 的杀毒扫描可能暂时占用它。
  fs.rmSync(appOutDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  return true
}

exports.default = async function beforePack(context) {
  const root = context.packager.projectDir
  const result = checkDistBuilt(path.join(root, 'dist'))
  if (!result.ok) throw new Error(`[before-pack] ${result.error}; run pnpm build before packaging`)
  const wheel =
    process.env.SPIRITAGENT_BUILD_RUNNER_WHEEL ||
    execFileSync(
      'uv',
      ['run', '--no-project', '--python', '3.13', 'python', path.join(root, '..', 'scripts', 'build_runner.py')],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
    ).trim()
  fs.writeFileSync(
    path.join(root, 'build', 'runner-wheel.sha256'),
    createHash('sha256').update(fs.readFileSync(wheel)).digest('hex')
  )
  if (context.electronPlatformName === 'win32') {
    const arch = windowsArchFromBuilder(context.arch)
    buildDesktopHost(targets[arch])
  } else if (context.electronPlatformName === 'darwin') {
    buildDesktopMacos(macosArchFromBuilder(context.arch))
  }
  const appOutDir = context && context.appOutDir
  try {
    if (cleanStaleAppOutDir(appOutDir)) {
      console.log(`[before-pack] removed stale unpacked dir before staging: ${appOutDir}`)
    }
  } catch (err) {
    console.warn(`[before-pack] could not clean ${appOutDir} (${err.message}); continuing`)
  }
}
