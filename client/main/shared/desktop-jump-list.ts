export interface DesktopJumpListTaskReference {
  id: string
  sourceName: string
}

/** helper 任务元数据。来源留在可信侧，图标路径经主进程转换后才下发渲染层。 */
export interface DesktopJumpListTask extends DesktopJumpListTaskReference {
  title: string
  description: string
  iconPath: string
  iconIndex: number
}
