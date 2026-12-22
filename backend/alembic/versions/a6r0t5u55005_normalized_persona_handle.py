"""Enforce the existing case-insensitive Persona handle contract.

Revision ID: a6r0t5u55005
Revises: a5q9s4u44004
"""
from alembic import op
import sqlalchemy as sa

revision = "a6r0t5u55005"
down_revision = "a5q9s4u44004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Never silently rename or merge existing public identities. A collision
    # requires explicit operator reconciliation before the upgrade.
    op.create_index("uq_personas_handle_normalized", "personas", [sa.text("lower(handle)")], unique=True)


def downgrade() -> None:
    op.drop_index("uq_personas_handle_normalized", table_name="personas")
