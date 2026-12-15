# 公共媒体

- [图片链](character_images.py)沿冻结参考保存[候选和进度](chain.py)，只回收本链落选产物。[检查结论](review_contracts.py)与[交付选择](selection.py)分开保存。[人工选用](manual_reviews.py)须核对业务资格，采纳方复验任务、身份与结果。
- [视频受理](video_jobs.py)与执行登记同事务提交。业务保存尝试和检查点，等待时释放名额。[队列终态](video_queue/ports.py)唤醒业务。若回执早于租约归还，执行器按期复查。
- [视频队列](video_queue/service.py)负责提交、轮询和取消。提交中断且无句柄时停止重发，有句柄但回执不符时按原 ID 续查。停机限时保存回执，数据库断连后重新取得锁才派发。
- 暂停保留结果，下载或检查中断从[原结果](video_results.py)继续。[依赖通知](continuations.py)可重投，按原操作标识接续。业务方经[交付接口](delivery.py)采纳、发布或绑定气泡。[语音合成](speech.py)统一解析[音色与版本](voices.py)。

验证取消、原句柄恢复、证据补齐与采纳事务中的资产交接。图片、视频和音频分别验收实际产物与呈现。
