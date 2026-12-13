import { computed } from 'nanostores'

import type { ActionDefinition } from '@protocol'

import { $actionActivity, refreshActionActivity } from './actions'
import { $sceneCreationIssue, $sceneTasks, type SceneAsset } from './environment'
import { refreshVisualJobs } from './visuals'

export type CreationActivityItem =
  | { id: string; section: 'actions'; action: Pick<ActionDefinition, 'id' | 'name' | 'status'> }
  | { id: string; section: 'environment'; scene?: SceneAsset }

export const $creationActivity = computed(
  [$actionActivity, $sceneTasks, $sceneCreationIssue],
  (actions, tasks, issue) => {
    const items: CreationActivityItem[] = actions.map(action => ({
      id: `action:${action.id}`,
      section: 'actions',
      action
    }))

    if (issue?.outcome === 'unknown') {
      items.push({ id: 'creation-unknown', section: 'environment' })
    }

    for (const scene of tasks) {
      if (scene.stage === 'waiting_upload') {
        items.push({ id: `environment:${scene.id}`, section: 'environment', scene })
      }
    }

    return items
  }
)

export const $creationAttention = computed($creationActivity, items => items.length > 0)

export async function hydrateCreationActivity(): Promise<void> {
  await Promise.all([refreshVisualJobs(), refreshActionActivity()])
}
