'use strict'

const path = require('node:path')
const fs = require('node:fs')
const { spawn, execFile, execSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
let electronPath = require('electron')
const { buildDesktopHost, targets } = require('./build-desktop-host.cjs')
const { buildDesktopMacos, readMacosExecutableArch } = require('./build-desktop-macos.cjs')
const { prepareDevelopmentElectron } = require('./windows-dpi-manifest.cjs')
const { readWindowsExecutableArch } = require('./windows-native-image.cjs')

const DEV_SERVER_URL = 'http://127.0.0.1:5174'
delete process.env.ELECTRON_RUN_AS_NODE
process.env.XCURSOR_SIZE ||= '24'
process.env.SPIRITAGENT_DESKTOP_DEV_SERVER = DEV_SERVER_URL
const clientRoot = path.resolve(__dirname, '..')

// 开发时优先使用仓库 Runner，保留显式环境配置。
const repoRoot = path.resolve(__dirname, '..', '..')
const venvRoot = path.join(repoRoot, 'runner', '.venv')
const venvPython =
  process.platform === 'win32' ? path.join(venvRoot, 'Scripts', 'python.exe') : path.join(venvRoot, 'bin', 'python')

if (!process.env.SPIRITAGENT_DESKTOP_PYTHON && fs.existsSync(venvPython)) {
  process.env.SPIRITAGENT_DESKTOP_PYTHON = venvPython
}
if (
  !process.env.SPIRITAGENT_DESKTOP_RUNNER_REPO_ROOT &&
  fs.existsSync(path.join(repoRoot, 'runner', 'spirit_agent_runner', '__main__.py'))
) {
  process.env.SPIRITAGENT_DESKTOP_RUNNER_REPO_ROOT = repoRoot
}

// Windows 控制台默认代码页 936(GBK)，会把 UTF-8 中文显示成乱码；
// chcp 输出随系统语言本地化，不解析，无条件执行幂等切换。
// 必须共享当前控制台：windowsHide/CREATE_NO_WINDOW 会让 chcp 改不到真正用于显示的代码页。
function ensureUtf8Console() {
  if (process.platform !== 'win32') return
  try {
    execSync('chcp 65001 >nul', { shell: 'cmd.exe', stdio: ['ignore', 'ignore', 'ignore'], windowsHide: false })
  } catch {
    // 无法切换时保持现状，仅影响显示。
  }
}
ensureUtf8Console()

let child = null
let exitIntent = null
let debounceTimer = null
let restartTimer = null
let restartReady = false
let restartSent = false
const tools = []
const startup = new AbortController()
let stoppingTools = false
let shutdownCode = 0

async function finishShutdown() {
  if (stoppingTools) return
  stoppingTools = true
  clearTimeout(restartTimer)
  if (tools.length) {
    stopBuildTools('SIGTERM')
    const forceTimer = setTimeout(() => stopBuildTools('SIGKILL'), 5000)
    let stopTimer
    try {
      await Promise.race([
        // 工具主动停止的退出码不覆盖引发关闭的原因。
        Promise.all(tools.map(tool => tool.closed)),
        new Promise(resolve => {
          stopTimer = setTimeout(() => {
            console.error('[launch-dev-electron] build tools did not stop within 10s; processes may remain.')
            shutdownCode ||= 1
            resolve()
          }, 10_000)
        })
      ])
    } finally {
      clearTimeout(forceTimer)
      clearTimeout(stopTimer)
    }
  }
  process.exit(shutdownCode)
}

function stopBuildTools(signal) {
  for (const { child, name } of tools) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue

    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, error => {
        if (error && child.exitCode === null && child.signalCode === null) {
          console.warn(`[launch-dev-electron] could not stop ${name} process tree:`, error.message)
          child.kill(signal)
        }
      })
    } else {
      try {
        process.kill(-child.pid, signal)
      } catch (error) {
        if (error.code !== 'ESRCH') {
          console.warn(`[launch-dev-electron] could not stop ${name} process group:`, error.message)
          child.kill(signal)
        }
      }
    }
  }
}

function startBuildTool(name, entry, args, onMessage) {
  const executable = path.join(path.dirname(require.resolve(`${name}/package.json`)), entry)
  const child = spawn(process.execPath, [executable, ...args], {
    cwd: clientRoot,
    stdio: onMessage ? ['ignore', 'inherit', 'inherit', 'ipc'] : ['ignore', 'inherit', 'inherit'],
    detached: process.platform !== 'win32',
    windowsHide: true
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  tools.push({ name, child, closed })
  if (onMessage) child.on('message', onMessage)
  child.once('error', error => {
    console.error(`[launch-dev-electron] ${name} failed:`, error)
    requestShutdown(`${name} failure`, 1)
  })
  child.once('close', (code, signal) => {
    if (exitIntent !== 'shutdown') requestShutdown(`${name} exited (${code ?? signal})`, code || 1)
  })
}

async function waitForDevelopment(isBundled) {
  const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(60_000)])
  const url = new URL('sprite.html', DEV_SERVER_URL)
  while (true) {
    signal.throwIfAborted()
    if (isBundled()) {
      try {
        const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
        await response.body?.cancel()
        if (response.ok) return
      } catch {
        // Vite 尚未监听或未响应，按同一启动时限继续探测。
      }
    }
    await delay(250, undefined, { signal })
  }
}

function sendRestartRequest() {
  if (!child || !exitIntent || !restartReady || restartSent) return
  restartSent = true
  child.send({ command: 'spiritagent:dev-restart' }, error => {
    if (error) console.warn('[launch-dev-electron] graceful restart request failed:', error.message)
  })
}

function requestExit() {
  const exitingChild = child
  clearTimeout(restartTimer)
  restartTimer = setTimeout(() => {
    if (child !== exitingChild || !exitIntent) return
    console.warn(
      '[launch-dev-electron] normal exit exceeded 60s; forcing only Electron main to stop. Desktop recovery remains with guardian.'
    )
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', exitingChild.pid.toString(), '/f'], {
        stdio: 'inherit',
        windowsHide: true
      })
      killer.on('error', error => {
        console.warn('[launch-dev-electron] taskkill failed:', error.message)
        exitingChild.kill('SIGKILL')
      })
      killer.on('exit', code => {
        if (code !== 0 && child === exitingChild) exitingChild.kill('SIGKILL')
      })
    } else {
      exitingChild.kill('SIGKILL')
    }
  }, 60_000)
  sendRestartRequest()
}

function requestRestart() {
  if (!child || exitIntent) return
  exitIntent = 'restart'
  console.log('[launch-dev-electron] main bundle rebuilt, waiting for desktop restoration and normal exit...')
  requestExit()
}

function requestShutdown(reason, code = 0) {
  if (code !== 0) shutdownCode = code
  if (exitIntent === 'shutdown') {
    if (!child) void finishShutdown()
    return
  }
  exitIntent = 'shutdown'
  startup.abort()
  clearTimeout(debounceTimer)
  console.log(`[launch-dev-electron] ${reason}: waiting for desktop restoration and normal exit...`)
  if (child) requestExit()
  else void finishShutdown()
}

process.on('SIGINT', () => requestShutdown('SIGINT'))
process.on('SIGTERM', () => requestShutdown('SIGTERM'))
process.on('SIGHUP', () => requestShutdown('SIGHUP'))

function spawnElectron() {
  if (exitIntent === 'shutdown') return
  child = spawn(electronPath, ['.'], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: process.env,
    cwd: clientRoot,
    shell: false,
    // 隔离终端取消信号；正常退出由 launcher 的 IPC 驱动。
    detached: true,
    windowsHide: true
  })
  const runningChild = child
  restartReady = false
  restartSent = false

  child.on('message', message => {
    if (child !== runningChild) return
    if (message?.event === 'spiritagent:dev-ready') {
      restartReady = true
      sendRestartRequest()
    }
  })

  child.on('error', err => {
    if (child !== runningChild) return
    console.error('[launch-dev-electron] failed to spawn electron:', err)
    if (!runningChild.pid) child = null
    requestShutdown('Electron failure', 1)
  })

  child.on('exit', (code, signal) => {
    if (child !== runningChild) return
    child = null
    clearTimeout(restartTimer)
    restartTimer = null
    if (exitIntent === 'restart') {
      exitIntent = null
      console.log('[launch-dev-electron] restarting electron...')
      spawnElectron()
    } else {
      requestShutdown('Electron exited', exitIntent === 'shutdown' ? 0 : (code ?? (signal ? 128 : 0)))
    }
  })
}

async function startDevelopment() {
  delete process.env.SPIRITAGENT_DESKTOP_DEV_PREPARATION_ERROR
  if (process.platform === 'win32') {
    try {
      const electronArch = readWindowsExecutableArch(electronPath)
      buildDesktopHost(targets[electronArch], { ifNeeded: true })
      electronPath = prepareDevelopmentElectron(electronPath)
    } catch (error) {
      process.env.SPIRITAGENT_DESKTOP_DEV_PREPARATION_ERROR = error.message
      console.warn(`[launch-dev-electron] 桌面模式尚未准备：${error.message}`)
      console.warn(
        '[launch-dev-electron] 继续启动窗口模式。准备好工具链后，在 client 目录运行 pnpm build:native，再重新启动 pnpm dev。'
      )
    }
  } else if (process.platform === 'darwin') {
    try {
      buildDesktopMacos(readMacosExecutableArch(electronPath), { ifNeeded: true })
    } catch (error) {
      process.env.SPIRITAGENT_DESKTOP_DEV_PREPARATION_ERROR = error.message
      console.warn(`[launch-dev-electron] 桌面模式尚未准备：${error.message}`)
      console.warn(
        '[launch-dev-electron] 继续启动窗口模式。安装 Xcode 命令行工具后运行 pnpm build:native，再重启 pnpm dev。'
      )
    }
  }

  if (exitIntent === 'shutdown') return
  // Electron 完成桌面恢复后再停止开发工具及其子进程。
  const bundles = new Set()
  startBuildTool('vite', 'bin/vite.js', ['--host', '127.0.0.1', '--port', '5174', '--strictPort'])
  startBuildTool(
    'tsup',
    'dist/cli-default.js',
    ['--watch', 'main', '--watch', 'shared', '--watch', '../shared'],
    message => {
      if (message?.event !== 'spiritagent:dev-bundle-built' || !['main', 'preload'].includes(message.bundle)) return
      bundles.add(message.bundle)
      if (child && !exitIntent) {
        clearTimeout(debounceTimer)
        debounceTimer = setTimeout(requestRestart, 300)
      }
    }
  )
  await waitForDevelopment(() => bundles.size === 2)
  if (exitIntent !== 'shutdown') spawnElectron()
}

void startDevelopment().catch(error => {
  if (exitIntent === 'shutdown') return
  console.error('[launch-dev-electron] development startup failed:', error.message)
  requestShutdown('startup failure', 1)
})
