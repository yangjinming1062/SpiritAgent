import type { Atom, ReadableAtom } from 'nanostores'

import { createPort } from '@/shared/lib/port'

interface PresentationPorts {
  $activeAvatarId: Atom<string | null>
  $companionName: ReadableAtom<string>
  $companionVoiceId: Atom<string>
  $portraitUrl: Atom<string | null>
  getResponsePreference: () => 'text' | 'voice'
}

const port = createPort<PresentationPorts>('presentation ports')

export const bindPresentationPorts = port.bind
export const presentationPorts = port.get
