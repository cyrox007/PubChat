"""Explicit opt-in for durable in-app Space mentions.

Revision ID: c8t2v7w77007
Revises: b7s1u6v66006
"""
from alembic import op
import sqlalchemy as sa

revision = "c8t2v7w77007"
down_revision = "b7s1u6v66006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("message_notification_preferences", sa.Column(
        "space_mentions_in_app", sa.Boolean(), nullable=False, server_default=sa.false(),
    ))


def downgrade() -> None:
    # Preserve opted-in consent and existing durable notifications. An older
    # client does not understand their exact recipient-only destination.
    used = op.get_bind().execute(sa.text(
        "SELECT EXISTS (SELECT 1 FROM message_notification_preferences WHERE space_mentions_in_app) "
        "OR EXISTS (SELECT 1 FROM user_notifications WHERE kind = 'space_mention')"
    )).scalar_one()
    if used:
        raise RuntimeError("Cannot downgrade live Space mention consent or notifications")
    op.drop_column("message_notification_preferences", "space_mentions_in_app")
