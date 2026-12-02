"""补回历史语音气泡已经交付的文件引用。"""

from alembic import op

revision: str = "0004"
down_revision: str = "0003"
branch_labels: tuple[str, ...] | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.execute("""
        CREATE TEMP TABLE message_voice_bindings ON COMMIT DROP AS
        SELECT DISTINCT m.user_id, m.id AS message_id, b #>> '{audio,url}' AS path
        FROM messages m CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(m.reply_json->'bubbles') = 'array' THEN m.reply_json->'bubbles' ELSE '[]'::jsonb END
        ) AS b
        WHERE m.content_type = 'companion_reply' AND b->>'type' = 'voice'
          AND b #>> '{audio,url}' LIKE 'companion-assets/' || m.user_id::text || '/%'
          AND b #>> '{audio,url}' ~ '^companion-assets/[0-9]+/([A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+$'
          AND b #>> '{audio,url}' !~ '/[.]{1,2}(/|$)'
    """)
    # 根据已交付快照恢复归属。哈希、大小等文件属性仍由实际读取登记，已回收文件按单泡重试恢复。
    op.execute("""
        INSERT INTO assets (user_id, path)
        SELECT DISTINCT user_id, path FROM message_voice_bindings
        ON CONFLICT (user_id, path) DO UPDATE SET state = 'ready', last_error = NULL WHERE assets.state = 'cleanup'
    """)
    op.execute("""
        INSERT INTO message_assets (user_id, message_id, asset_id)
        SELECT b.user_id, b.message_id, a.id FROM message_voice_bindings b
        JOIN assets a ON a.user_id = b.user_id AND a.path = b.path AND a.state != 'deleted'
        ON CONFLICT (message_id, asset_id) DO NOTHING
    """)


def downgrade() -> None:
    # 这些关系也由旧结构支持，回退修订应保留仍在使用的音频。
    pass
