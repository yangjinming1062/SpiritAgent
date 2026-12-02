"""区分异步留言与需要现场的陪伴事项，记录定向跟进的所属会话。"""

import sqlalchemy as sa
from alembic import op

revision: str = "0005"
down_revision: str = "0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for table in ("cron_jobs", "companion_intents"):
        op.add_column(table, sa.Column("requires_desktop", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("companion_intents", sa.Column("conversation_id", sa.BigInteger(), nullable=True))
    op.create_foreign_key(
        "fk_companion_intents_conversation_owner",
        "companion_intents",
        "conversations",
        ["user_id", "conversation_id"],
        ["user_id", "id"],
        ondelete="CASCADE",
    )
    # 派生会话能复制历史，设备收件位置只索引实际发送的原件。
    op.add_column("messages", sa.Column("inbox_delivery", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.create_index(
        "ix_messages_proactive_inbox",
        "messages",
        ["user_id", "conversation_id", sa.text("id DESC")],
        postgresql_where=sa.text("inbox_delivery"),
    )


def downgrade() -> None:
    op.drop_index("ix_messages_proactive_inbox", table_name="messages")
    op.drop_column("messages", "inbox_delivery")
    op.drop_constraint("fk_companion_intents_conversation_owner", "companion_intents", type_="foreignkey")
    op.drop_column("companion_intents", "conversation_id")
    for table in ("companion_intents", "cron_jobs"):
        op.drop_column(table, "requires_desktop")
