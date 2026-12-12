# 公共媒体

维护图像和视频制作、候选、供应商尝试以及声音方案。业务模块拥有采纳、发布和气泡绑定。

| 修改任务 | 代码入口 |
|---|---|
| 图片链、候选选择与检查视图 | [image_generation.py](image_generation.py)、[chain.py](chain.py)、[selection.py](selection.py)、[review_views.py](review_views.py) |
| 视频任务、远端队列与接收 | [video_jobs.py](video_jobs.py)、[队列服务](video_queue/service.py)、[video_results.py](video_results.py) |
| 采纳端口与冻结输入 | [delivery.py](delivery.py)、[reference_reader.py](reference_reader.py)、[continuations.py](continuations.py) |
| 声音方案与合成 | [voices.py](voices.py)、[speech.py](speech.py) |
| 资产保护与启停恢复 | [asset_references.py](asset_references.py)、[lifecycle.py](lifecycle.py) |

## 检查与恢复

- [检查契约](review_contracts.py) 分别保存视觉结论与交付选择。[人工选用入口](manual_reviews.py) 核对业务资格，消费模块在采纳前校验结果。
- 视频受理与[执行登记](../jobs/README.md)同事务提交。业务保存尝试和接续点，等待时释放名额。队列终态唤醒业务，定期复查覆盖回执早于租约归还的情况。暂停保留结果，下载或检查中断后从原结果继续。
- 队列负责提交、轮询和取消。提交中断且没有句柄时停止重发。已有句柄的回执不符时沿原 ID 续查。停机限时保存回执，数据库锁断开后重新持锁再派发。
- 每次交付核对任务和身份，图像链只回收自身的落选产物。声音合成由统一入口解析音色及版本。
- 验证原句柄恢复、取消、证据补齐、采纳事务与资产交接。真实图片、视频和音频须检查实际产物及呈现。
