# 外观与衣柜

- [确认头像与全身图](avatar_service.py)后保留原图。取材时一次读取两张图和[身份版本](identity.py)，采纳前再次核对。换图后仍可沿用已有透明造型。
- [透明图与视觉观察](background_tasks.py)独立恢复。[初始化事件](../../workflows/visual_events.py)触发内置动作同步与备片，[重启](../../workflows/onboarding/initial_appearance.py)时接续基础动态和初始场景。
- [图片任务](image_jobs.py)沿冻结输入、原结果和检查证据续行。先将路径写入检查点，文件可用后才随采纳[登记资产](asset_bindings.py)并完成任务。
- [衣柜草稿](outfit_service.py)使用正式资产。仅有参考图时识别失败须中止。入柜前核对草稿和文件，描述中断可手动重试。分别检查[人工选用](outfit_reviews.py)和[自主制作与生活步骤](outfit_jobs.py)。

验证并发采纳、身份切换后迟到的结果和重启。用实际素材核对[出镜参考](visual_identity.py)、透明度与客户端显示。
