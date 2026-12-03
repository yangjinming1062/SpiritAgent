"""会话引用、异步作品回报及可见气泡计数。"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "002"
down_revision = "001"
branch_labels = None
depends_on = None

_COUNT = """CREATE FUNCTION conversation_reply_bubble_count(bubbles jsonb, preset varchar) RETURNS integer
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT CASE WHEN preset = 'companion' THEN jsonb_array_length(jsonb_path_query_array(bubbles,
        '$[*] ? ((@.type != "image" && @.type != "video") || (@.status == "ready" && (!exists(@.followup_source_id) || @.followup_source_id == null)))'))
        ELSE jsonb_array_length(bubbles) END
$$"""
_OLD = "jsonb_array_length(messages.reply_json['bubbles'])"
_NEW = "conversation_reply_bubble_count(messages.reply_json['bubbles'], conversations.system_preset_id)"


def _replace_count_functions(before: str, after: str) -> None:
    # 001 已冻结的统计函数只替换结构化回复的计数项。先锁定写入，历史增量与新触发器同时生效。
    op.execute("LOCK TABLE messages, conversations IN SHARE ROW EXCLUSIVE MODE")
    for suffix in ("insert", "update", "delete", "context"):
        name = f"conversation_statistics_{suffix}()"
        prior = before.replace("'", "''")
        replacement = after.replace("'", "''")
        op.execute(f"""DO $change$
            DECLARE definition text := pg_get_functiondef('{name}'::regprocedure);
            BEGIN
                IF strpos(definition, '{prior}') = 0 THEN RAISE EXCEPTION 'Unexpected definition of {name}'; END IF;
                EXECUTE replace(definition, '{prior}', '{replacement}');
            END $change$""")


def _upgrade_existing_counts() -> None:
    op.execute(f"""WITH delta AS (
        SELECT messages.conversation_id, sum(({_NEW}) - ({_OLD})) AS value
        FROM messages JOIN conversations ON conversations.id = messages.conversation_id
        WHERE messages.content_type = 'companion_reply' AND messages.call_record_id IS NULL
          AND jsonb_typeof(messages.reply_json['bubbles']) = 'array'
        GROUP BY messages.conversation_id
    ) UPDATE conversations SET visible_message_count = visible_message_count + delta.value
      FROM delta WHERE conversations.id = delta.conversation_id AND delta.value <> 0""")


def _inbox_index(position: str) -> None:
    op.drop_index("ix_messages_proactive_inbox", table_name="messages")
    op.create_index(
        "ix_messages_proactive_inbox",
        "messages",
        ["user_id", "conversation_id", sa.text(f"{position} DESC")],
        postgresql_where=sa.text("inbox_delivery"),
    )


def upgrade() -> None:
    op.add_column("messages", sa.Column("reply_to_json", postgresql.JSONB(none_as_null=True), nullable=True))
    op.add_column("messages", sa.Column("media_followup_key", sa.String(96), nullable=True))
    op.add_column("messages", sa.Column("inbox_position", sa.BigInteger(), nullable=True))
    op.create_unique_constraint("uq_messages_media_followup_key", "messages", ["media_followup_key"])
    _inbox_index("coalesce(inbox_position, id)")
    op.create_index(
        "ix_messages_user_inbox_position",
        "messages",
        ["user_id", "inbox_position"],
        postgresql_where=sa.text("inbox_position IS NOT NULL"),
    )
    op.execute(_COUNT)
    _replace_count_functions(_OLD, _NEW)
    _upgrade_existing_counts()


def downgrade() -> None:
    _replace_count_functions(_NEW, _OLD)
    _inbox_index("id")
    op.drop_index("ix_messages_user_inbox_position", table_name="messages")
    op.execute("DROP FUNCTION conversation_reply_bubble_count(jsonb, varchar)")
    op.drop_constraint("uq_messages_media_followup_key", "messages", type_="unique")
    op.drop_column("messages", "inbox_position")
    op.drop_column("messages", "media_followup_key")
    op.drop_column("messages", "reply_to_json")
