# 小红书采集服务

[镜像](Dockerfile)固定并校验上游源码，应用[浏览器与路由补丁](upstream.patch)。Compose 构建源用 `XHS_BUILD_GOPROXY`、`XHS_BUILD_GOSUMDB`，独立构建用 `GOPROXY`、`GOSUMDB`。保留模块签名校验。`XHS_PROXY` 只影响浏览器出站。

- 仅限容器内网调用。[账户接口](login_admin.go)使用 Backend 传入的凭证和独立临时目录。扫码和采集共用 `XHS_MAX_BROWSERS`，满额返回 503。
- 按 `owner` 与 `session_id` 定位扫码会话，短信复用原浏览器，每次请求只提交一次。[适配器](../xiaohongshu.py)取回凭证，待 [Backend 保存](../../../features/configuration/social_accounts.py)后清理会话。替换、过期或重启会使未完成的扫码失效。

验证并发扫码、替换、取消、满额与重启。用有效个人登录实测短信验证、搜索和详情。
