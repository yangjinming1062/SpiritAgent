# macOS 桌面原生模块

[Node-API 入口](desktop-macos.mm)由[主进程](../main/lifecycle/desktop-macos-host.ts)调用。[宿主](host.mm)在主线程处理 AppKit 表面与图标绘制，后台执行读盘与辅助功能（AX）操作。排队计入时限，已提交给系统的操作超时后须核实结果。

| 入口 | 约束 |
|---|---|
| [桌面层级](surfaces.mm) | 背景在图标下，交互窗用普通层。屏幕和 AX 以主屏左上为逻辑原点，主进程转为交互屏本地 DIP |
| [应用目录](applications.mm) | 限时、限深度和数量扫描，跨来源去重。保留有效项并按来源报告失败 |
| [窗口识别](windows.mm) | 切换 Space 即作废旧 ID。仅当前 Space 已识别的窗口可在最小化后保留归属 |
| [窗口操作](actions.mm) | 复核身份、屏幕与模态状态。全屏须先退出再迁移。仅通过系统按钮请求关闭，保存提示由原应用处理 |

## 构建与验证

macOS 安装 Xcode CLT 后，在仓库根执行 `pnpm --dir client build:native`。[构建脚本](../scripts/build-desktop-macos.cjs)按 arm64、x64 分别编译，部署目标默认 12.0，可用 `MACOSX_DEPLOYMENT_TARGET` 覆盖。

只读检查加载、权限和元数据，保持授权与窗口状态不变。枚举、激活、迁移和关闭须在已授权的图形会话实测。
