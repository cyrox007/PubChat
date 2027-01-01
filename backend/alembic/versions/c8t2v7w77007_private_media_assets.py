"""Link private asset upload intents to durable reservations.

Revision ID: c8t2v7w77007
Revises: b7s1u6v66006
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "c8t2v7w77007"
down_revision = "b7s1u6v66006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "media_assets",
        sa.Column("uid", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("account_uid", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("request_uid", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("storage_key", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("purpose", sa.String(16), nullable=False),
        sa.Column("declared_mime", sa.String(64), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.PrimaryKeyConstraint("uid"),
        sa.UniqueConstraint("storage_key"),
        sa.UniqueConstraint("account_uid", "request_uid", name="uq_media_asset_request"),
        sa.ForeignKeyConstraint(
            ["account_uid", "request_uid"],
            ["media_upload_reservations.account_uid", "media_upload_reservations.request_uid"],
            name="fk_media_asset_reservation", ondelete="RESTRICT",
        ),
        sa.CheckConstraint("size_bytes > 0", name="ck_media_asset_size"),
        sa.CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name="ck_media_asset_sha256"),
        sa.CheckConstraint("purpose IN ('post', 'story', 'reel')", name="ck_media_asset_purpose"),
        sa.CheckConstraint("status IN ('pending', 'quarantined', 'discarded')", name="ck_media_asset_status"),
    )


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT EXISTS (SELECT 1 FROM media_assets)")).scalar_one():
        raise RuntimeError("Cannot downgrade while private media asset intents exist")
    op.drop_table("media_assets")
