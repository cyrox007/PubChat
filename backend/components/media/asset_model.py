"""Private upload intents and immutable bytes; not a publication contract."""
from sqlalchemy import BigInteger, CheckConstraint, Column, ForeignKeyConstraint, String, UniqueConstraint
from sqlalchemy.dialects.postgresql import UUID

from database import Database


class MediaAsset(Database.Base):
    __tablename__ = "media_assets"
    uid = Column(UUID(as_uuid=True), primary_key=True)
    account_uid = Column(UUID(as_uuid=True), nullable=False)
    request_uid = Column(UUID(as_uuid=True), nullable=False)
    storage_key = Column(UUID(as_uuid=True), nullable=False, unique=True)
    size_bytes = Column(BigInteger, nullable=False)
    sha256 = Column(String(64), nullable=False)
    purpose = Column(String(16), nullable=False)
    declared_mime = Column(String(64), nullable=False)
    status = Column(String(16), nullable=False)
    __table_args__ = (
        ForeignKeyConstraint(
            ["account_uid", "request_uid"],
            ["media_upload_reservations.account_uid", "media_upload_reservations.request_uid"],
            name="fk_media_asset_reservation", ondelete="RESTRICT",
        ),
        UniqueConstraint("account_uid", "request_uid", name="uq_media_asset_request"),
        CheckConstraint("size_bytes > 0", name="ck_media_asset_size"),
        CheckConstraint("sha256 ~ '^[0-9a-f]{64}$'", name="ck_media_asset_sha256"),
        CheckConstraint("purpose IN ('post', 'story', 'reel')", name="ck_media_asset_purpose"),
        CheckConstraint("status IN ('pending', 'quarantined', 'discarded')", name="ck_media_asset_status"),
    )
