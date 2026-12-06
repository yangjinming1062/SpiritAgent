'use strict'

const { spawnSync } = require('node:child_process')
const path = require('node:path')

const cli = path.join(path.dirname(require.resolve('electron-builder/package.json')), 'cli.js')
const result = spawnSync(process.execPath, [cli, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=16384' }
})

if (result.error) throw result.error
process.exitCode = result.status ?? 1
