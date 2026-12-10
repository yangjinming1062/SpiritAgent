# 远程授权

负责手机设备的扫码配对、会话和撤权。

- [use_cases.py](use_cases.py) 受理配对、兑换和撤权，[security.py](security.py) 管理令牌、Cookie 与 Origin，[deps.py](../deps.py) 供请求鉴权复用，[HTTP 路由](../../../entrypoints/http/routes/remote.py) 负责连接收尾。
- 兑换、刷新和账户安全变更先按账户串行，再锁待兑换记录。设备令牌只保存哈希。批量撤权提交后，网关复查当前连接的授权并关闭失效连接，重试时同样执行。已受理回合仍由[账户运行态](../../../runtime/chat_accounts.py) 持有。
- 修改身份入口时核对上传前鉴权、限流和账户维护。验证覆盖扫码重放、并发撤权、重连与已受理回合。
