<div align="center">

<img src="client/assets/icon.png" alt="唤生图标" width="96" />

# 唤生 SpiritAgent

**创造一个拥有自己生活的 AI 伙伴。**

从一句描述或一张参考图开始。今天一起读的文章，明天可能出现在它的笔记、日记或你们的下一次聊天里。

[实机演示](#实机演示) · [开始使用](#开始使用) · [自托管与开发](#自托管与开发)

</div>

![创造伙伴、见证生活、相处与共同做事](docs/media/overview.svg)

## 实机演示

[![播放唤生 1.4.5 macOS 实机演示](docs/media/demo-cover.jpg)](docs/media/demo.mp4)

[观看视频](docs/media/demo.mp4) · [唤生 1.4.5 · macOS 实录](docs/media/README.md) · 1 分 31 秒 · 中文解说与字幕

从生活区翻看伙伴的速写故事，再到创作页挑选造型、查看环境和动作，最后打开作品库预览成片。

## 开始使用

1. 向管理员取得激活码，从 [Releases](https://github.com/yangjinming1062/SpiritAgent/releases) 下载 Windows `.exe` 或 macOS `.dmg`，联网运行安装器。Mac 上需打开「唤生」完成安装，之后从「应用程序」启动 `SpiritAgent.app`。
2. 输入激活码，设定名字、物种、性格和说话方式，确认头像与全身形象。可选固定音色、设计或克隆声音，也可先用文字交流。
3. 双击悬浮精灵打开「轻语」。长对话和素材管理在主窗口进行。切到桌面模式后，可以在指定屏幕展示生活场景，用 Dock 启动应用或切换窗口。
4. 如需手机访问，在「设置 → 手机访问」选择「连接手机」，用手机扫码，同页可撤销授权。手机需能访问后端，录音请用 HTTPS。

| 想做什么 | 从这里开始 |
|---|---|
| 看它最近在忙什么 | 在「生活」按主题或日期看近况、事项进展、阅读笔记、来源、作品和第一人称日记。伙伴可以跨天继续、暂停或放下手头的事。 |
| 聊天与相处 | 发送文字、语音、图片或视频，也可打电话。伙伴会决定是否接听。你可以调整主动联系频率，在「伙伴 → 记忆」管理资料、修改或遗忘记忆。 |
| 布置桌面 | 用造型、环境与动作素材制作图片或视频，或导入自己的作品。审核通过的环境或整景影像可设为默认壁纸。 |
| 一起做事 | 让文案秘书润色邮件，和语言老师练习或翻译。可安排云端定时任务，电脑在线并启用本机工具后还能处理文件、操作浏览器和桌面。 |

**本机工具以你的用户权限运行。** 停止任务不会撤销已执行的操作。文件、截图和结果可能发给后端与模型，请只连接可信服务。

### 覆盖安装与卸载

- macOS 覆盖安装时先退出唤生，挂载目标版本的安装镜像。在终端输入 `open -n -a` 和空格，拖入镜像内的「唤生」安装器，再输入空格和 `--args --repair` 并回车。联网完成安装后在「设置 → 应用与高级 → 关于」核对版本。
- Windows 卸载会尝试删除默认目录下的凭据、缓存和日志，清除后需重新激活。升级保留数据。自定义目录需另行处理。

## 自托管与开发

用 Linux [Docker Compose 部署后端](backend/README.md#docker-compose-部署)，设置[对外地址](backend/README.md#端口与对外访问)供设备和需要拉取附件的供应商访问。在 `/admin/` 配置模型、创建账户并取得激活码。透明形象制作需要[抠像模型](backend/README.md#透明素材模型)，语音与媒体按需配置，费用取决于供应商。

后端就绪后，桌面开发机安装 uv、[Node.js 和 pnpm 指定版本](client/package.json)及原生工具链（[Windows](client/desktop-windows/README.md#构建) / [macOS](client/desktop-macos/README.md#构建与验证)）。从仓库根目录运行以下命令。

```sh
uv sync --project runner --frozen
pnpm --dir client install
pnpm --dir client dev
```

[产品设计](docs/DESIGN.md) · [系统架构](docs/ARCHITECTURE.md) · [按任务查文档](AGENTS.md) · [检查、构建与发布](scripts/README.md)
