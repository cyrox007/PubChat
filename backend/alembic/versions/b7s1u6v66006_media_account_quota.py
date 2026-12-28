"""Add unconfigured Account media quota and reservation ledger.

Revision ID: b7s1u6v66006
Revises: a6r0t5u55005
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "b7s1u6v66006"
down_revision = "a6r0t5u55005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "media_quota_policy",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("default_limit_bytes", sa.BigInteger(), nullable=True),
        sa.CheckConstraint("id = 1", name="ck_media_quota_policy_singleton"),
        sa.CheckConstraint("default_limit_bytes >= 0", name="ck_media_quota_policy_limit"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.execute("INSERT INTO media_quota_policy (id) VALUES (1)")
    op.create_table(
        "account_media_quotas",
        sa.Column("account_uid", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("limit_override_bytes", sa.BigInteger(), nullable=True),
        sa.Column("used_bytes", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
        sa.Column("reserved_bytes", sa.BigInteger(), nullable=False, server_default=sa.text("0")),
        sa.CheckConstraint("limit_override_bytes >= 0", name="ck_account_media_quota_override"),
        sa.CheckConstraint("used_bytes >= 0", name="ck_account_media_quota_used"),
        sa.CheckConstraint("reserved_bytes >= 0", name="ck_account_media_quota_reserved"),
        sa.CheckConstraint("used_bytes <= 9223372036854775807 - reserved_bytes", name="ck_account_media_quota_total"),
        sa.ForeignKeyConstraint(["account_uid"], ["accounts.uid"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("account_uid"),
    )
    op.create_table(
        "media_upload_reservations",
        sa.Column("account_uid", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("request_uid", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("closed_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("size_bytes > 0", name="ck_media_reservation_size"),
        sa.CheckConstraint("status IN ('pending', 'committed', 'released', 'expired')", name="ck_media_reservation_status"),
        sa.CheckConstraint("expires_at > created_at", name="ck_media_reservation_expiry"),
        sa.CheckConstraint(
            "(status = 'pending' AND closed_at IS NULL) OR "
            "(status <> 'pending' AND closed_at IS NOT NULL)",
            name="ck_media_reservation_closed",
        ),
        sa.ForeignKeyConstraint(["account_uid"], ["account_media_quotas.account_uid"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("account_uid", "request_uid"),
    )
    op.create_index(
        "ix_media_reservation_account_expiry", "media_upload_reservations",
        ["account_uid", "status", "expires_at"],
    )


def downgrade() -> None:
    # Do not silently drop live accounting or a configured limit.
    active = op.get_bind().execute(sa.text(
        "SELECT EXISTS (SELECT 1 FROM account_media_quotas) OR "
        "EXISTS (SELECT 1 FROM media_quota_policy WHERE default_limit_bytes IS NOT NULL)"
    )).scalar_one()
    if active:
        raise RuntimeError("Cannot downgrade configured media quota accounting")
    op.drop_index("ix_media_reservation_account_expiry", table_name="media_upload_reservations")
    op.drop_table("media_upload_reservations")
    op.drop_table("account_media_quotas")
    op.drop_table("media_quota_policy")
