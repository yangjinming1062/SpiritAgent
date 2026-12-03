'use strict'

const fs = require('node:fs')
const path = require('node:path')

// 复用既有安装产物时，构建器可据此核对放入同一安装器的 wheel。
exports.default = ({ file, packager }) => {
  if (['.exe', '.dmg'].includes(path.extname(file))) {
    fs.copyFileSync(path.join(packager.projectDir, 'build', 'runner-wheel.sha256'), file + '.runner-sha256')
  }
}
