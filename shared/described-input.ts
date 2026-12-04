/** 描述整理的唯一拼装点：空段丢弃，多段按行连接；整理成功后调用方清空补充输入。 */
export function composeDescribedInput(description: string, refinement: string): string {
  return [description.trim(), refinement.trim()].filter(Boolean).join('\n')
}

/** 草稿中的幅度可以是模型估计，只有明确标记的要求才随用户确认生效。 */
export function confirmedActionDesign(draft: Record<string, unknown>): Record<string, unknown> {
  return { ...draft, motion_intensity_explicit: draft.motion_intensity_explicit === true }
}
