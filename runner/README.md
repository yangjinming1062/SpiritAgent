# Runner

Runner 在用户设备执行本机工具，后端账户凭据由宿主应用持有。

## 任务入口

| 改动 | 入口 |
|---|---|
| 工具定义、探测及执行 | [features](spirit_agent_runner/features/)、[运行时目录](spirit_agent_runner/runtime/tools.py)、[ToolDefinition](spirit_agent_runner/contracts/tooling.py) |
| RPC、配置与调用恢复 | [RPC](spirit_agent_runner/transport/rpc.py)、[application.py](spirit_agent_runner/runtime/application.py)、[calls.py](spirit_agent_runner/runtime/calls.py)、[journal.py](spirit_agent_runner/runtime/journal.py) |
| 终端、SSH 与代码 | [execution](spirit_agent_runner/features/execution/) |
| 浏览器、桌面和文件 | [browser](spirit_agent_runner/features/browser/)、[desktop](spirit_agent_runner/features/desktop/)、[files](spirit_agent_runner/features/files/)、[file_safety.py](spirit_agent_runner/infrastructure/file_safety.py) |
| 启动与资源装配 | [bootstrap.py](spirit_agent_runner/bootstrap.py) |

## 装配、调用与资源

`bootstrap` 装配资源，transport 调用 runtime，runtime 通过工具定义访问能力。工具代码与目录就近维护，通用原语归 infrastructure。[分层检查](../scripts/check_runner_architecture.py)核对依赖和资源所有权。

- 调用持有固定配置和取消信号。普通调用与代码子调用共用工具执行器，后者还受专用白名单与预算约束。
- 能力持有环境、浏览器、桌面和文件资源。退出关闭准入并收尾调用，租约在实际操作结束后释放。后台进程保持创建时的环境归属。
- [调用日志](spirit_agent_runner/runtime/journal.py)用本机 SQLite 事务发布认领与终态，未取得认领时拒绝执行。日志查询和提交使用独立线程。有终态时按原 `call_id` 和请求指纹重放。取消或进程异常退出后，外部副作用仍可能需要核对。

## 开发与交付

开发与安装使用同一模块。仓库根执行：

```sh
uv sync --project runner --frozen
uv run --project runner --frozen python -I -m spirit_agent_runner --check
```

[启动入口](spirit_agent_runner/__main__.py) 在 Windows 和 macOS 使用隔离模式，`SPIRITAGENT_DESKTOP_TOKEN` 由宿主经环境传入。`--check` 校验依赖与静态工具定义，运行态资源另验。

## 终端与子进程

[执行环境](spirit_agent_runner/features/execution/environments/)控制本机与 SSH 的环境租约，切换类型、目标或凭据前先等在途工作结束。SSH 按相对路径同步指定的凭据文件和媒体缓存。建连时记录本次目标的缓存清单，收尾时回传本次新增或修改的缓存。清单不可用时只核对已上传的文件。两端独立新建同名缓存时保留本机文件，更新已有凭据时保留本机访问权限。密码模式依赖 `SSH_ASKPASS_REQUIRE`（OpenSSH 8.4+，Windows 8.9+）。SSH 后台会话不支持 stdin。远端副作用未知时先核对状态。

[代码执行](spirit_agent_runner/features/execution/code/)用独立 Python 进程。执行模式控制目录、解释器和环境变量，代码按执行环境权限运行。浏览器和桌面验证使用已授权的独立会话。设备可探测、请求已受理与操作实际完成分别判断。

## 文件与网络边界

[文件准入](spirit_agent_runner/infrastructure/file_safety.py)使用规范路径，修改规则须覆盖链接和 Windows 联接点。输出中的[脱敏](spirit_agent_runner/infrastructure/redact.py)基于模式识别，磁盘原文保留。[浏览器地址检查](spirit_agent_runner/features/browser/tools/navigation.py)按能力覆盖特定操作，部署时仍由网络出口限制实际可达目标。

## 桌面操控

[`computer_use`](spirit_agent_runner/features/desktop/cu_schema.py) 提供截图、控件检查和键鼠操作。操作后复查沿用最近一次成功捕获的模式。macOS 由 Runner 启动自带驱动，读取控件需要辅助功能权限，截取图像需要屏幕录制权限。Windows 键鼠输入作用于实际桌面，覆盖的目标窗口可能需要先提到前台。

## 验证

修改调用链时覆盖取消、日志重放和退出。文件路径、进程树与桌面输入按宿主实测。SSH 和打包 wheel 分别验证。
