import '../../../theme.css'

import { createDesktopPlayer } from './player/engine'

const [first, second] = document.querySelectorAll('video')
const backdrop = document.querySelector('div')
const poster = document.querySelector('img')
const transitionFrame = document.querySelector('canvas')

if (!first || !second || !backdrop || !poster || !transitionFrame) {
  throw new Error('Missing desktop background layer')
}

const dispose = createDesktopPlayer({ first, second, backdrop, poster, transitionFrame })

if (import.meta.hot) {
  import.meta.hot.dispose(dispose)
}
