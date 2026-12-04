# 小红书账户采集服务

为 Backend 提供账户隔离的扫码和采集接口。[Dockerfile](Dockerfile) 固定上游版本、校验和与构建入口，[upstream.patch](upstream.patch) 调整浏览器及注册，[login_admin.go](login_admin.go) 提供账户接口，[后端适配器](../xiaohongshu.py) 负责调用。

## 构建与运行

- 通过 `XHS_BUILD_GOPROXY`、`XHS_BUILD_GOSUMDB` 设置 Compose 构建源，独立构建使用 `GOPROXY`、`GOSUMDB`，保留模块签名校验。`XHS_PROXY` 只用于运行时浏览器出站。
- 服务仅供 Compose 内部调用。请求使用后端传入的凭证，浏览器使用独立临时目录，扫码和采集共用 `XHS_MAX_BROWSERS` 限额，满额返回 503。

## 扫码与验证

扫码按 `owner` 和 `session_id` 定位，短信验证复用原浏览器，一次请求只提交一次。凭证交接采用「读取结果 → Backend 确认保存 → 清理结果」，过期与替换清理临时会话。服务重启后重新扫码。

验证并发扫码、替换、取消、满额和重启。有效个人登录后的搜索、详情和短信验证需实测。
