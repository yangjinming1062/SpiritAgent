# Runner 本机工具

[启动入口](spirit_agent_runner/__main__.py)仅支持 Windows 和 macOS。宿主保管后端账户凭据，通过 `--desktop-endpoint` 和环境变量 `SPIRITAGENT_DESKTOP_TOKEN` 连接 Runner。

## 调用与恢复

[装配入口](spirit_agent_runner/bootstrap.py)管理资源。[RPC](spirit_agent_runner/transport/rpc.py)调用[运行时](spirit_agent_runner/runtime/application.py)，[执行器](spirit_agent_runner/runtime/tools.py)按[工具定义](spirit_agent_runner/contracts/tooling.py)探测并调用能力。定义与实现同放 `features`，通用原语归 `infrastructure`。

- [调用](spirit_agent_runner/runtime/calls.py)固定配置快照与取消信号。退出先停止接单并收尾调用。各能力管理自己的资源，操作结束才释放租约。
- 带 `call_id` 的请求须先在[本机 SQLite 日志](spirit_agent_runner/runtime/journal.py)认领。专用线程串行读写。重复请求按工具名和参数指纹核对，匹配则复用已有终态。取消、进程异常或结果未知时先核实副作用。
- [代码执行](spirit_agent_runner/features/execution/code/)使用独立 Python 进程，权限继承执行环境。执行模式决定目录、解释器与环境变量。子调用复用执行器，另受白名单和预算限制。

## 终端与 SSH

修改执行类型、SSH 目标或凭据后，如旧命令或后台进程仍占用[环境](spirit_agent_runner/features/execution/manager.py)，新目标的调用会被拒绝。仅改目录或超时时沿用旧环境至空闲。

- [SSH](spirit_agent_runner/features/execution/environments/_env_ssh.py)密码登录依赖 `SSH_ASKPASS_REQUIRE=force`（OpenSSH 8.4+，Windows 8.9+）。远端需 Bash 与 tar，后台进程不支持 stdin。
- [文件同步](spirit_agent_runner/features/execution/environments/_env_file_sync.py)按 Home 相对路径上传指定凭据与缓存。首次上传后记录远端清单，收尾回传凭据变更和新增或修改的缓存。清单不可用时只核对已上传文件。
- 两端独立新建同名缓存时保留本机文件。已上传文件双方都改动时以远端为准，更新凭据保留本机权限。

## 权限与验证

[文件准入](spirit_agent_runner/infrastructure/file_safety.py)按规范路径校验，修改时须验证链接与 Windows 联接点。[输出脱敏](spirit_agent_runner/infrastructure/redact.py)按模式匹配，磁盘原文保留。[浏览器导航](spirit_agent_runner/features/browser/tools/navigation.py)检查目标并在重定向后复核落点，实际可达范围由网络出口限制。

[`computer_use`](spirit_agent_runner/features/desktop/cu_schema.py)操作后沿用最近成功捕获的模式复查。[macOS 驱动](spirit_agent_runner/features/desktop/cu_cua_backend.py)依次从 Home 下的 `bin`、依赖 wheel 和 `PATH` 查找。读控件需辅助功能权限，截图需屏幕录制权限。Windows 键鼠作用于实际桌面，目标被遮挡时先置前。

在仓库根运行以下命令，检查依赖与静态工具定义。

```sh
uv sync --project runner --frozen
uv run --project runner --frozen python -I -m spirit_agent_runner --check
```

另验取消、日志重放、退出、SSH 和发布 wheel。文件路径和进程树按平台实测。浏览器与桌面使用已授权的独立会话，分别核实能力探测、请求受理和实际结果。
