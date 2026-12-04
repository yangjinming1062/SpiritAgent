# Runner

Runner 在用户设备执行本机工具，后端账户凭据由宿主应用持有。

## 任务入口

| 改动 | 入口 |
|---|---|
| 工具定义、探测及执行 | [features](spirit_agent_runner/features/)、[运行时目录](spirit_agent_runner/runtime/tools.py)、[ToolDefinition](spirit_agent_runner/contracts/tooling.py) |
| RPC、配置与调用恢复 | [RPC](spirit_agent_runner/transport/rpc.py)、[application.py](spirit_agent_runner/runtime/application.py)、[calls.py](spirit_agent_runner/runtime/calls.py)、[journal.py](spirit_agent_runner/runtime/journal.py) |
| 终端、SSH 与代码 | [execution](spirit_agent_runner/features/execution/) |
| 浏览器、桌面和文件 | [browser](spirit_agent_runner/features/browser/)、[desktop](spirit_agent_runner/features/desktop/)、[files](spirit_agent_runner/features/files/)、[file_safety.py](spirit_agent_runner/infrastructure/file_safety.py) |
| 技能、作用域与启动 | [skills](spirit_agent_runner/features/skills/)、[scope.py](spirit_agent_runner/contracts/scope.py)、[bootstrap.py](spirit_agent_runner/bootstrap.py) |

## 装配、调用与资源

`bootstrap` 装配资源，transport 调用 runtime，runtime 通过工具定义访问能力。工具代码与目录就近维护，通用原语归 infrastructure。[分层检查](../scripts/check_runner_architecture.py)核对依赖和资源所有权。

- 调用固定配置、取消信号和学习域。普通调用与代码子调用共用工具执行器，后者还受专用白名单与预算约束。
- 能力持有环境、浏览器、桌面和文件资源。退出关闭准入并收尾调用，租约在实际操作结束后释放。后台进程保持创建时的环境归属。
- [调用日志](spirit_agent_runner/runtime/journal.py)记录原子认领和终态。取消可能留下未知结果，恢复查询按原 `call_id`。有终态时直接复用结果。

## 开发与交付

开发与安装使用同一模块。仓库根执行：

```sh
uv sync --project runner --frozen
uv run --project runner --frozen python -I -m spirit_agent_runner --check
```

[启动入口](spirit_agent_runner/__main__.py) 在 Windows 和 macOS 使用隔离模式，`SPIRITAGENT_DESKTOP_TOKEN` 由宿主经环境传入。`--check` 校验依赖与静态工具定义，运行态资源另验。

## 终端与子进程

[执行环境](spirit_agent_runner/features/execution/environments/)控制本机与 SSH 的环境租约，切换类型、目标或凭据前先等在途工作结束。SSH 需要可用的 OpenSSH 客户端，密码模式依赖 `SSH_ASKPASS_REQUIRE`（OpenSSH 8.4+，Windows 8.9+）。SSH 后台会话不支持 stdin。远端副作用未知时先核对状态。

[代码执行](spirit_agent_runner/features/execution/code/)用独立 Python 进程。执行模式控制目录、解释器和环境变量，代码按执行环境权限运行。浏览器和桌面验证使用已授权的独立会话。设备可探测、请求已受理与操作实际完成分别判断。

## 文件与网络边界

[文件准入](spirit_agent_runner/infrastructure/file_safety.py)使用规范路径，修改规则须覆盖链接和 Windows 联接点。输出中的[脱敏](spirit_agent_runner/infrastructure/redact.py)基于模式识别，磁盘原文保留。[浏览器地址检查](spirit_agent_runner/features/browser/tools/navigation.py)按能力覆盖特定操作，部署时仍由网络出口限制实际可达目标。

## 按预设学习技能

[技能服务](spirit_agent_runner/features/skills/)按固定学习域读写。共享技能修改时复制到本域，删除只影响本域。写入校验结构与路径，技能内容继续受工具准入约束。[协议生成器](../scripts/generate_protocol.py)核对学习预设与 Backend 一致。

## 验证

修改调用链时覆盖取消、日志重放、退出和域隔离。文件路径、进程树与桌面输入按宿主实测。SSH 和打包 wheel 分别验证。
