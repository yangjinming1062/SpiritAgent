import { atom } from 'nanostores'

import { log } from '@/shared/lib/log'
import { gatewayApi } from '@/shared/platform/desktop'

export const $callAudioBusy = atom(false)

export function bindCallAudioFocus(): () => void {
  let revision = 0

  const dispose = gatewayApi().onVoiceEvent(event => {
    if (event.kind === 'busy') {
      revision++
      $callAudioBusy.set(event.busy)
    }
  })

  void gatewayApi()
    .voiceBusy()
    .then(busy => {
      if (revision === 0) {
        $callAudioBusy.set(busy)
      }
    })
    .catch(error => {
      if (revision === 0) {
        log.warn('voice-call', 'Could not read initial audio focus', error)
      }
    })

  return () => {
    revision++
    dispose()
  }
}
