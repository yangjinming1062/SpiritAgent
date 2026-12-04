"""删除已下线的技能设置和工具集开关。"""

from alembic import op

revision = "007"
down_revision = "006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("DELETE FROM user_settings WHERE setting_key = 'skills' OR setting_key LIKE 'skills.%'")
    op.execute("""
        UPDATE user_settings SET setting_value = setting_value - 'skills_system'
        WHERE setting_key = 'toolsets.disabled' AND jsonb_typeof(setting_value) = 'array'
          AND setting_value ? 'skills_system'
        """)


def downgrade() -> None:
    # 已删除的偏好无法还原，旧版使用缺省值。
    pass
