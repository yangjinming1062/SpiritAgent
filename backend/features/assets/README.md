# 正式资产生命周期

维护账户内正式文件登记、引用交接和回收。

| 修改任务 | 代码入口 |
|---|---|
| 路径登记与资产行锁 | [service.py](service.py)、[models.py](models.py) |
| 活引用、业务贡献与写入保护 | [references.py](references.py)、[贡献装配](../../bootstrap/assets.py)、[write_protection.py](../../infrastructure/assets/write_protection.py) |
| 发现待删文件、重试和清理 | [lifecycle.py](lifecycle.py) |

## 引用交接

- 提交前绑定冻结输入、候选与证据。写入保护延续到提交，工具子任务沿用父任务所有者，独立后台任务自行持有保护。
- 采纳回滚后原任务仍持有候选。提交回执不明时保留文件，由扫描按持久引用回收。新增资产类型须提供引用和清理贡献。

## 回收与失败

- 持用户资产锁与资产行锁复查引用和写入保护。提交删除终态并释放锁后再清除业务引用，中断可续。
- [历史删除](../conversation/asset_releases.py)锁定记录并登记释放，提交后停止任务、清理文件。写入受保护或删除失败时重试，目录不可读时停止该账户回收。
- 验证采纳并发、回滚、删除失败、迟到写入和交接窗口。
