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
- 视频受理在同一事务登记制作和 [持久执行](../jobs/README.md)。等待供应商时，业务保存原尝试并释放派发器名额。队列提交终态时唤醒业务收尾，定期复查可覆盖回执早于租约归还的情况。用户暂停期间保留结果，恢复后继续接收。
- 公共队列拥有远端提交、轮询与取消。停机时为已收到的供应商回执保留有限的落库时间。数据库队列锁断开后暂停派发，重新持锁时沿原任务 ID 续查。业务保存尝试关联和接续点，下载或检查中断沿原结果接续。
- 每次交付核对任务和身份，图像链只回收自身的落选产物。声音合成由统一入口解析音色及版本。
- 验证原句柄恢复、取消、证据补齐、采纳事务与资产交接。真实图片、视频和音频须检查实际产物及呈现。
