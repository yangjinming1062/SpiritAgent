import { computed } from 'nanostores'

import { $actionActivity, refreshActionActivity } from './actions'
import { $sceneCreationIssue, $sceneTasks, type SceneAsset } from './environment'
import { refreshVisualJobs } from './visuals'

/** 活动条目的用户可读分组：进行中的制作与需要用户处理的事项。 */
type CreationActivityGroup = 'working' | 'attention'

export interface CreationActivityItem {
  id: string
  group: CreationActivityGroup
  /** 内部状态码原样保留，展示文案由消费方映射。 */
  state: string
  section: 'actions' | 'environment'
  actionId?: string
  scene?: SceneAsset
}

/** 创作首页读取素材任务，影像制作进展在作品库呈现。 */
export const $creationActivity = computed(
  [$actionActivity, $sceneTasks, $sceneCreationIssue],
  (unlistedActions, sceneTasks, creationIssue) => {
    const items: CreationActivityItem[] = []

    for (const action of unlistedActions) {
      const working = action.status === 'pending' || action.status === 'reviewing'

      items.push({
        id: `action:${action.id}`,
        group: working ? 'working' : 'attention',
        state: action.status,
        section: 'actions',
        actionId: action.id
      })
    }

    if (creationIssue?.outcome === 'unknown') {
      items.push({
        id: 'environment:creation-unknown',
        group: 'attention',
        state: 'creation_unknown',
        section: 'environment'
      })
    }

    for (const scene of sceneTasks) {
      items.push({
        id: `environment:${scene.id}`,
        group: scene.stage === 'waiting_upload' ? 'attention' : 'working',
        state: scene.stage,
        section: 'environment',
        scene
      })
    }

    return items
  }
)

/** 只有真正需要用户关注时才显示显著提醒；正常后台制作只保留适度的进行状态。 */
export const $creationAttention = computed($creationActivity, items => items.some(item => item.group === 'attention'))

/** 登录与重连后的任务摘要补读：只触发各模块已有读取入口，失败静默等待事件或页面读取。 */
export async function hydrateCreationActivity(): Promise<void> {
  await Promise.allSettled([refreshVisualJobs(), refreshActionActivity()])
}
