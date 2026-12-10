# macOS 桌面原生模块

Node-API 模块管理自有桌面表面的层级、应用元数据和辅助功能窗口操作。模式交接由 [Client 主进程](../main/lifecycle/desktop-macos-host.ts)负责。

| 改动 | 入口 |
|---|---|
| 导出与共享宿主 | [desktop-macos.mm](desktop-macos.mm)、[host.mm](host.mm) |
| 表面与 Space | [surfaces.mm](surfaces.mm) |
| 应用目录、窗口与操作 | [applications.mm](applications.mm)、[windows.mm](windows.mm)、[actions.mm](actions.mm) |

- AppKit 表面和图标绘制在主线程进行，读盘与 AX 调用在后台。排队计入预算，已交给系统且超时的操作保留未知结果。
- 应用目录一次遍历各来源，统一去重并保留已取得的有效条目。读取受时间、目录深度和应用数量限制，无法验证的来源带回失败原因。
- 背景在桌面图标下方，交互窗使用普通层。屏幕与 AX 坐标使用主屏左上原点的逻辑坐标，由主进程转交互屏本地 DIP。
- Space 变化时撤销旧窗口 ID。仅在当前 Space 观察过的窗口才保留最小化后的归属。跨屏操作复核身份、屏幕及模态限制，关闭经系统按钮，保存提示由应用处理。

## 构建与验证

macOS 12 及以上，arm64 和 x64 分别构建。在 macOS 配好 Xcode CLT 后从仓库根执行 `pnpm --dir client build:native`，架构和产物由 [build-desktop-macos.cjs](../scripts/build-desktop-macos.cjs)定义。

加载、权限状态和元数据可只读检查。窗口枚举、激活、关闭和迁移在授权图形会话实机验收。只读探针保持权限和窗口状态原样。
