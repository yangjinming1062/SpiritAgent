import path from 'node:path'

import type { DesktopActivity } from '@ipc/contracts'

import { isRecord } from '../../../shared/is-record'

type CategoryTable = Record<Exclude<DesktopActivity['category'], 'unknown' | null>, readonly string[]>

const WINDOWS_ALLOWLIST = {
  ide: [
    'code.exe',
    'devenv.exe',
    'idea64.exe',
    'pycharm64.exe',
    'webstorm64.exe',
    'sublime_text.exe',
    'nvim.exe',
    'vim.exe',
    'clion.exe',
    'rider.exe',
    'rubymine64.exe',
    'goland64.exe',
    'atom.exe'
  ],
  music: ['spotify.exe', 'qqmusic.exe', 'cloudmusic.exe', 'musicbee.exe', 'foobar2000.exe'],
  reader: [
    'acrobat.exe',
    'acrord32.exe',
    'sumatrapdf.exe',
    'zathura.exe',
    'calibre.exe',
    'ebookreader.exe',
    'foxitreader.exe'
  ],
  gaming: [
    'steam.exe',
    'epicgameslauncher.exe',
    'minecraft.exe',
    'riotclientux.exe',
    'riotclientservices.exe',
    'battle.net.exe',
    'origin.exe',
    'steamwebhelper.exe'
  ],
  browsing: ['chrome.exe', 'firefox.exe', 'msedge.exe', 'brave.exe', 'opera.exe', 'vivaldi.exe']
} as const satisfies CategoryTable

const MACOS_BUNDLE_PREFIXES = {
  ide: [
    'com.microsoft.vscode',
    'com.jetbrains.',
    'com.sublimetext.',
    'com.qvacua.vim',
    'org.vim.macvim',
    'com.github.atom'
  ],
  music: ['com.spotify.client', 'com.netease.163music', 'com.apple.music'],
  reader: ['com.adobe.acrobat', 'com.adobe.reader', 'com.apple.ibooks', 'read.amazon.kindle'],
  gaming: ['com.valvesoftware.steam', 'com.epicgames.epicgameslauncher'],
  browsing: [
    'com.google.chrome',
    'org.mozilla.firefox',
    'com.microsoft.edgemac',
    'com.brave.browser',
    'com.operasoftware.opera'
  ]
} as const satisfies CategoryTable

function classifyFocus(app: Record<string, unknown>): DesktopActivity['category'] {
  if (!Object.keys(app).length) {
    return null
  }

  const name = typeof app.name === 'string' ? app.name.toLowerCase() : ''
  const bundle = typeof app.bundle === 'string' ? app.bundle.toLowerCase() : ''
  const executable = path.win32.basename(name)

  for (const category of ['ide', 'music', 'reader', 'gaming', 'browsing'] as const) {
    const matches =
      process.platform === 'darwin'
        ? MACOS_BUNDLE_PREFIXES[category].some(
            prefix => bundle.startsWith(prefix) || name.includes(prefix.replace('com.', ''))
          )
        : WINDOWS_ALLOWLIST[category].some(item => item === executable)

    if (matches) {
      return category
    }
  }

  return 'unknown'
}

// 标题、路径和应用标识只留在本机主进程。
export function readActivity(raw: unknown, applyLock: (locked: boolean | null) => boolean): DesktopActivity {
  if (!isRecord(raw)) {
    throw new Error('Invalid activity snapshot')
  }

  const { idle_seconds: idle, locked, fullscreen, focused_app: app } = raw

  if (
    !isRecord(app) ||
    (app.name !== undefined && typeof app.name !== 'string') ||
    (app.bundle !== undefined && typeof app.bundle !== 'string') ||
    (locked !== null && typeof locked !== 'boolean') ||
    (fullscreen !== null && typeof fullscreen !== 'boolean') ||
    typeof idle !== 'number' ||
    !Number.isFinite(idle)
  ) {
    throw new Error('Invalid activity snapshot')
  }

  return { category: classifyFocus(app), fullscreen, available: applyLock(locked) && fullscreen === false && idle >= 0 }
}
