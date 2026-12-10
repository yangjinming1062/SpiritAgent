# 数据库维护手册

默认部署使用 PostgreSQL 16，初始迁移安装 `vector` 和 `pg_trgm`。模型定义当前结构，迁移定义现有数据库如何更新。[部署入口](../backend/README.md#docker-compose-部署)

## 模型入口

[完整 ORM 注册](../backend/bootstrap/models.py)供应用和 Alembic 共用。字段、索引和关系从对应模型读取，JSON 结构从同域 schema 或 contracts 读取。

| 要查什么 | 源码入口 |
|---|---|
| 公共主键与时间、账户联合外键 | [models.py](../backend/infrastructure/models.py)、[schema.py](../backend/infrastructure/schema.py) |
| 账户、设备、配置 | [账户](../backend/features/accounts/models.py)、[手机授权](../backend/features/accounts/remote/models.py)、[模型配置](../backend/features/configuration/models.py)、[设置](../backend/features/configuration/settings/models.py) |
| 会话、请求账本、派生统计 | [会话与消息](../backend/features/conversation/models.py)、[请求受理](../backend/features/conversation/submission_models.py)、[触发器](../backend/features/conversation/statistics.py) |
| 任务、供应商尝试、正式文件 | [任务基类](../backend/infrastructure/job_models.py)、[任务与引用](../backend/features/jobs/models.py)、[视频队列](../backend/features/media/video_queue/models.py)、[资产](../backend/features/assets/models.py) |
| 视觉身份、环境、动作、影像成品 | [外观](../backend/features/appearance/models.py)、[环境](../backend/features/scenes/models.py)、[动作](../backend/features/action_library/models.py)、[成品和播放](../backend/features/visuals/models.py) |
| 生活轨迹、日记、记忆 | [生活](../backend/features/life/models.py)、[日记](../backend/features/journal/models.py)、[记忆](../backend/features/memory/models.py) |
| 调度与事件交付 | [Cron](../backend/features/automation/models.py)、[夜间活动](../backend/workflows/nightly/models.py)、[Outbox](../backend/runtime/events/models.py) |

## 迁移与校验

- 将结构和存量数据变更写入 [Alembic 修订](../backend/alembic/versions/)。在隔离 PostgreSQL 分别验证空库升级、已有数据升级和受影响的读写路径。
- 影像迁移单向执行。迁移先登记已分享附件和续作素材的引用，再清除被替换的成品并登记文件回收。完成后应用直接读写当前结构。[影像迁移](../backend/alembic/versions/002_current_visuals.py)
- 视频队列迁移清除人工核对专用字段，将缺少远端任务 ID 的未确认提交结算为终态。[队列迁移](../backend/alembic/versions/003_remove_video_queue_admin.py)
- 持久任务迁移为在途视频、影像和生活步骤补登记，保留原任务、暂停状态与供应商句柄。[持久任务迁移](../backend/alembic/versions/004_durable_work.py)
- 检索迁移清除无法计算余弦距离的派生向量。正文与关键词索引继续用于查询，向量由原补建入口恢复。[检索迁移](../backend/alembic/versions/005_invalid_search_vectors.py)
- 生产升级前停止写入，备份数据库和匹配的数据目录。Backend 启动执行 `alembic upgrade head`，启动后检查 `/health`，在 `backend/` 核对以下命令输出的修订一致。

```bash
docker compose exec backend uv run alembic current
docker compose exec backend uv run alembic heads
```

[Alembic 装配](../backend/alembic/env.py)开启类型和服务端默认值比对。部分索引的谓词、索引方法、操作符类以及触发器等 SQL 对象需与实际数据库单独核对。

## 删除与恢复

| 操作 | 注意事项与入口 |
|---|---|
| 还原备份 | 停止 Backend 写入，成对还原同一时点的数据库和数据目录。在隔离环境核对文件引用和修订，防止恢复中的任务访问生产供应商。 |
| 删除账户 | 走[账户维护入口](../backend/workflows/maintenance/admin_operations.py)，由应用收敛任务和文件后删除。已登记远端任务 ID 的尝试在原凭据可用时由队列收尾。 |
| 回收文件与任务 | 活引用保护正式文件。保留和回收条件见[资产](../backend/features/assets/README.md)、[任务清理](../backend/features/jobs/service.py)、[影像引用](../backend/features/visuals/asset_references.py)。 |
| 删除或遗忘记忆 | 从[记忆记录](../backend/features/memory/records.py)定位证据、修订和防止重学的遗忘指纹。 |
