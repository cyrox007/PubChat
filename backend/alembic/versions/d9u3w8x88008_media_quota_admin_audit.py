"""Audit explicitly administered media quota values.

Revision ID: d9u3w8x88008
Revises: c8t2v7w77007
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "d9u3w8x88008"
down_revision = "c8t2v7w77007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "media_quota_audit",
        sa.Column("uid", sa.BigInteger(), sa.Identity(), primary_key=True),
        sa.Column("scope", sa.String(16), nullable=False),
        sa.Column("actor_account_uid", postgresql.UUID(as_uuid=True), sa.ForeignKey("accounts.uid", ondelete="SET NULL"), nullable=True),
        sa.Column("target_account_uid", postgresql.UUID(as_uuid=True), sa.ForeignKey("accounts.uid", ondelete="SET NULL"), nullable=True),
        sa.Column("old_limit_bytes", sa.BigInteger(), nullable=True),
        sa.Column("new_limit_bytes", sa.BigInteger(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("CURRENT_TIMESTAMP")),
        sa.CheckConstraint("scope IN ('default', 'account')", name="ck_media_quota_audit_scope"),
        sa.CheckConstraint("scope <> 'default' OR target_account_uid IS NULL", name="ck_media_quota_audit_default"),
        sa.CheckConstraint("(old_limit_bytes IS NULL OR old_limit_bytes >= 0) AND (new_limit_bytes IS NULL OR new_limit_bytes >= 0)", name="ck_media_quota_audit_bytes"),
    )
    op.create_index("ix_media_quota_audit_scope_target_uid", "media_quota_audit", ["scope", "target_account_uid", "uid"])


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT EXISTS (SELECT 1 FROM media_quota_audit)")).scalar_one():
        raise RuntimeError("Cannot downgrade while media quota administration audit exists")
    op.drop_table("media_quota_audit")
