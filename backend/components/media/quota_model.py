"""Durable accounting for media reservations, separate from legacy uploads."""
from sqlalchemy import BigInteger, CheckConstraint, Column, DateTime, ForeignKey, Identity, Index, Integer, String, text
from sqlalchemy.dialects.postgresql import UUID

from database import Database


class MediaQuotaPolicy(Database.Base):
    __tablename__ = "media_quota_policy"
    id = Column(Integer, primary_key=True)
    default_limit_bytes = Column(BigInteger, nullable=True)
    __table_args__ = (
        CheckConstraint("id = 1", name="ck_media_quota_policy_singleton"),
        CheckConstraint("default_limit_bytes >= 0", name="ck_media_quota_policy_limit"),
    )


class AccountMediaQuota(Database.Base):
    __tablename__ = "account_media_quotas"
    account_uid = Column(UUID(as_uuid=True), ForeignKey("accounts.uid", ondelete="CASCADE"), primary_key=True)
    limit_override_bytes = Column(BigInteger, nullable=True)
    used_bytes = Column(BigInteger, nullable=False, server_default=text("0"))
    reserved_bytes = Column(BigInteger, nullable=False, server_default=text("0"))
    __table_args__ = (
        CheckConstraint("limit_override_bytes >= 0", name="ck_account_media_quota_override"),
        CheckConstraint("used_bytes >= 0", name="ck_account_media_quota_used"),
        CheckConstraint("reserved_bytes >= 0", name="ck_account_media_quota_reserved"),
        CheckConstraint("used_bytes <= 9223372036854775807 - reserved_bytes", name="ck_account_media_quota_total"),
    )


class MediaUploadReservation(Database.Base):
    __tablename__ = "media_upload_reservations"
    account_uid = Column(
        UUID(as_uuid=True), ForeignKey("account_media_quotas.account_uid", ondelete="CASCADE"), primary_key=True,
    )
    request_uid = Column(UUID(as_uuid=True), primary_key=True)
    size_bytes = Column(BigInteger, nullable=False)
    status = Column(String(16), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    closed_at = Column(DateTime(timezone=True), nullable=True)
    __table_args__ = (
        CheckConstraint("size_bytes > 0", name="ck_media_reservation_size"),
        CheckConstraint(
            "status IN ('pending', 'committed', 'released', 'expired')",
            name="ck_media_reservation_status",
        ),
        CheckConstraint("expires_at > created_at", name="ck_media_reservation_expiry"),
        CheckConstraint(
            "(status = 'pending' AND closed_at IS NULL) OR "
            "(status <> 'pending' AND closed_at IS NOT NULL)",
            name="ck_media_reservation_closed",
        ),
        Index("ix_media_reservation_account_expiry", "account_uid", "status", "expires_at"),
    )


class MediaQuotaAudit(Database.Base):
    """Append-only changes to quota configuration (not object access)."""

    __tablename__ = "media_quota_audit"
    uid = Column(BigInteger, Identity(), primary_key=True)
    scope = Column(String(16), nullable=False)
    actor_account_uid = Column(UUID(as_uuid=True), ForeignKey("accounts.uid", ondelete="SET NULL"), nullable=True)
    target_account_uid = Column(UUID(as_uuid=True), ForeignKey("accounts.uid", ondelete="SET NULL"), nullable=True)
    old_limit_bytes = Column(BigInteger, nullable=True)
    new_limit_bytes = Column(BigInteger, nullable=True)
    created_at = Column(DateTime(timezone=True), nullable=False, server_default=text("CURRENT_TIMESTAMP"))
    __table_args__ = (
        CheckConstraint("scope IN ('default', 'account')", name="ck_media_quota_audit_scope"),
        CheckConstraint("scope <> 'default' OR target_account_uid IS NULL", name="ck_media_quota_audit_default"),
        CheckConstraint("(old_limit_bytes IS NULL OR old_limit_bytes >= 0) AND (new_limit_bytes IS NULL OR new_limit_bytes >= 0)", name="ck_media_quota_audit_bytes"),
        Index("ix_media_quota_audit_scope_target_uid", "scope", "target_account_uid", "uid"),
    )
