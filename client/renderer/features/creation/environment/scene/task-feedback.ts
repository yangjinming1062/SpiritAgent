import type { Dictionary } from '@/shared/strings'

import type { SceneAsset } from './state'

export function sceneTaskFeedback(
  scene: SceneAsset | null,
  strings: Dictionary,
  slow = false
): { state: 'waiting' | 'working'; title: string; description: string } | null {
  if (!scene) {
    return null
  }

  const t = strings.living.scene

  if (scene.status === 'paused') {
    return {
      state: 'waiting',
      title: t.statuses.paused,
      description:
        scene.stage === 'provider_wait'
          ? t.providerWaitHint
          : scene.stage === 'account_wait'
            ? t.accountWaitHint
            : t.resumeWaitHint
    }
  }

  const replacing = scene.regeneration?.status === 'pending'

  if (!replacing && scene.status !== 'pending') {
    return null
  }

  const stage = replacing ? scene.regeneration?.stage : scene.stage

  if (stage === 'waiting_upload') {
    return { state: 'waiting', title: strings.selfSource.envWaiting, description: t.waitingUploadHint }
  }

  let title = replacing ? t.imageRegenerating : slow ? t.slow : t.pendingOverlay

  if (stage === 'analyze') {
    title = t.analyzing
  } else if (stage === 'evaluating' || stage === 'submitting') {
    title = t.checking
  }

  return { state: 'working', title, description: replacing ? strings.creation.canLeave : t.pendingOverlayHint }
}
