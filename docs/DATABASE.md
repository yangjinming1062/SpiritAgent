# 数据库维护

[Compose](../backend/docker-compose.yml) 使用 PostgreSQL 16。[初始迁移](../backend/alembic/versions/001_initial.py) 安装 `vector` 和 `pg_trgm`。

## 模型与迁移

- 从[共用 ORM 注册入口](../backend/bootstrap/models.py)定位各域模型，公共字段查[基类](../backend/infrastructure/models.py)，JSON 查同域 schema 或 contracts。注册时还会补齐[账户联合外键](../backend/infrastructure/schema.py)并登记[会话统计触发器](../backend/features/conversation/statistics.py)。
- 结构与存量数据变更写入 [Alembic 修订](../backend/alembic/versions/)。在隔离库验证空库、带数据升级及相关读写。[Alembic](../backend/alembic/env.py) 比对类型和服务端默认值，索引谓词、方法、操作符类与触发器需对照实库复核。

## 升级与核验

1. **修订 002 至 006 均不可降级。** 停接新任务，处理在途工作并停写，成对备份数据库与数据目录（默认 `backend/data`）。
2. [部署新版 Backend](../backend/README.md#部署与排障)，[启动时](../backend/bootstrap/lifecycle.py)自动执行 `alembic upgrade head`。检查 `/health` 返回 200，在 `backend/` 运行以下命令，确认两者修订号一致。

   ```sh
   docker compose exec backend uv run alembic current
   docker compose exec backend uv run alembic heads
   ```

3. 按本次执行的修订核对数据和文件引用，再恢复对外服务。

| 受影响数据 | 核对结果 |
|---|---|
| [002 作品](../backend/alembic/versions/002_current_visuals.py) | 先登记已分享附件和续作素材的引用，再移除旧成品并登记文件回收。 |
| [003 视频队列](../backend/alembic/versions/003_remove_video_queue_admin.py) | 移除人工核对字段。缺远端任务 ID 的 `submitting`、`blocked` 视频尝试转为 `stopped`，远端结果仍未知。 |
| [004 持久任务](../backend/alembic/versions/004_durable_work.py) | 按状态补登记视频、影像、生活步骤与经历附件，保留原任务和供应商句柄。用户暂停的影像保持暂停。 |
| [005 检索](../backend/alembic/versions/005_invalid_search_vectors.py) | 清除范数越界的派生向量，保留正文和关键词检索，向量可补建。 |
| [006 公开日常](../backend/alembic/versions/006_stage_routine.py) | 保留已有作品、壁纸与在途任务。移除缺少播放时机的旧复用清单，安排下一次重新判断。核对临时换装的原造型归属和手动选择时间。 |

## 删除与恢复

- **还原**时停写，恢复同一时点的数据库和数据目录。在隔离环境核对修订和文件引用，阻止恢复任务访问生产供应商。
- [删除账户](../backend/workflows/maintenance/admin_operations.py)时停止账户活动、匿名化视频队列，先删文件再删账户行。清理失败可重试。已登记远端 ID 的任务仍需原凭据收尾。
- [任务清理](../backend/features/jobs/service.py)后仍须核对[影像引用](../backend/features/visuals/asset_references.py)，由[资产模块](../backend/features/assets/README.md)回收无活引用的文件。
- [遗忘记忆](../backend/features/memory/memory_store.py)清空正文，移除[证据、修订和向量](../backend/features/memory/records.py)，保留来源指纹以防重学。
