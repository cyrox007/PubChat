"""Account-level reservation accounting; caller owns the transaction.

These are internal operations, not a public upload or administrative API.
A caller must derive account_uid from authenticated server identity and pass
verified storage metadata to commit. Do not mix with legacy attachment storage.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from components.identity.model import Account
from components.media.quota_model import AccountMediaQuota, MediaQuotaPolicy, MediaUploadReservation

_MAX_BIGINT = 2**63 - 1
_MAX_RESERVATION_SECONDS = 3600
_MAX_EXPIRY_BATCH = 100


class MediaQuotaError(ValueError):
    """Domain failure, to be mapped by a future server-side API."""


class QuotaNotConfigured(MediaQuotaError):
    pass


class QuotaExceeded(MediaQuotaError):
    pass


class ReservationConflict(MediaQuotaError):
    pass


class MediaAccountUnavailable(MediaQuotaError):
    pass


@dataclass(frozen=True)
class QuotaStatus:
    limit_bytes: int | None
    used_bytes: int
    reserved_bytes: int

    @property
    def remaining_bytes(self) -> int:
        return max(0, (self.limit_bytes or 0) - self.used_bytes - self.reserved_bytes)


@dataclass(frozen=True)
class ReservationStatus:
    request_uid: UUID
    size_bytes: int
    status: str
    expires_at: datetime


def _validate_bytes(value: int | None, *, optional: bool = False, positive: bool = False) -> None:
    if optional and value is None:
        return
    if type(value) is not int or not (1 if positive else 0) <= value <= _MAX_BIGINT:
        raise ValueError("invalid quota bytes")


async def _policy(db: AsyncSession, *, exclusive: bool = False) -> MediaQuotaPolicy:
    # Shared for reservations and account policy reads; exclusive for global changes.
    policy = (await db.execute(
        select(MediaQuotaPolicy).where(MediaQuotaPolicy.id == 1)
        .with_for_update(read=not exclusive).execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if policy is None:
        raise QuotaNotConfigured("missing policy singleton")
    return policy


async def _account_quota(
    db: AsyncSession, account_uid: UUID, *, create: bool, active_only: bool = False,
) -> AccountMediaQuota | None:
    # The Account row is the lock even before a quota row exists. Same Account,
    # regardless of Persona or device. All callers acquire locks in this order.
    account = (await db.execute(
        select(Account).where(Account.uid == account_uid).with_for_update()
        .execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if account is None or (active_only and (account.status != "active" or account.deleted_at is not None)):
        raise MediaAccountUnavailable("account unavailable")
    quota = (await db.execute(
        select(AccountMediaQuota).where(AccountMediaQuota.account_uid == account_uid)
        .with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()
    if quota is None and create:
        quota = AccountMediaQuota(account_uid=account_uid, used_bytes=0, reserved_bytes=0)
        db.add(quota)
        await db.flush()
    return quota


def _status(policy: MediaQuotaPolicy, quota: AccountMediaQuota | None) -> QuotaStatus:
    limit = policy.default_limit_bytes
    if quota is None:
        return QuotaStatus(limit, 0, 0)
    if quota.limit_override_bytes is not None:
        limit = quota.limit_override_bytes
    return QuotaStatus(limit, quota.used_bytes, quota.reserved_bytes)


async def get_quota_status(
    db: AsyncSession, account_uid: UUID, *, active_only: bool = False,
) -> QuotaStatus:
    """Consistent read, never creates a ledger row or expires reservations."""
    policy = await _policy(db)
    return _status(policy, await _account_quota(db, account_uid, create=False, active_only=active_only))


async def set_default_quota(db: AsyncSession, limit_bytes: int | None) -> None:
    """Internal configuration primitive; future admin endpoint must add RBAC/audit."""
    _validate_bytes(limit_bytes, optional=True)
    policy = await _policy(db, exclusive=True)
    policy.default_limit_bytes = limit_bytes
    await db.flush()


async def set_account_quota_override(db: AsyncSession, account_uid: UUID, limit_bytes: int | None) -> QuotaStatus:
    _validate_bytes(limit_bytes, optional=True)
    policy = await _policy(db)
    quota = await _account_quota(db, account_uid, create=True)
    quota.limit_override_bytes = limit_bytes
    await db.flush()
    return _status(policy, quota)


async def _now(db: AsyncSession) -> datetime:
    # Database wall clock *after* obtaining locks, not transaction start time.
    return (await db.execute(select(func.clock_timestamp()))).scalar_one()


async def _reservation(db: AsyncSession, account_uid: UUID, request_uid: UUID) -> MediaUploadReservation | None:
    return (await db.execute(
        select(MediaUploadReservation).where(
            MediaUploadReservation.account_uid == account_uid,
            MediaUploadReservation.request_uid == request_uid,
        ).with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()


def _result(row: MediaUploadReservation) -> ReservationStatus:
    return ReservationStatus(row.request_uid, row.size_bytes, row.status, row.expires_at)


def _finish(quota: AccountMediaQuota, row: MediaUploadReservation, status: str, now: datetime) -> None:
    if row.status != "pending":
        return
    if status not in {"committed", "released", "expired"}:
        raise ValueError("invalid terminal reservation status")
    if quota.reserved_bytes < row.size_bytes:
        raise MediaQuotaError("reservation accounting mismatch")
    quota.reserved_bytes -= row.size_bytes
    if status == "committed":
        quota.used_bytes += row.size_bytes
    row.status = status
    row.closed_at = now


async def reserve_media_bytes(
    db: AsyncSession, account_uid: UUID, request_uid: UUID, size_bytes: int, *, ttl_seconds: int,
) -> ReservationStatus:
    """Reserve new bytes; reuse request_uid only for the same size.

    Replay returns the original state/deadline even if the policy changed.
    A terminal reservation never becomes pending again. A new request UID
    requires a new admission check. The caller commits or rolls back.
    """
    _validate_bytes(size_bytes, positive=True)
    if not isinstance(request_uid, UUID):
        raise ValueError("request UID must be UUID")
    if type(ttl_seconds) is not int or not 1 <= ttl_seconds <= _MAX_RESERVATION_SECONDS:
        raise ValueError("invalid reservation TTL")
    policy = await _policy(db)
    quota = await _account_quota(db, account_uid, create=True, active_only=True)
    row = await _reservation(db, account_uid, request_uid)
    now = await _now(db)
    if row is not None:
        if row.size_bytes != size_bytes:
            raise ReservationConflict("request UID has a different size")
        if row.status == "pending" and row.expires_at <= now:
            _finish(quota, row, "expired", now)
            await db.flush()
        return _result(row)
    status = _status(policy, quota)
    if status.limit_bytes is None:
        raise QuotaNotConfigured("account quota is not configured")
    if size_bytes > status.remaining_bytes:
        raise QuotaExceeded("insufficient media capacity")
    row = MediaUploadReservation(
        account_uid=account_uid, request_uid=request_uid, size_bytes=size_bytes,
        status="pending", created_at=now, expires_at=now + timedelta(seconds=ttl_seconds),
    )
    quota.reserved_bytes += size_bytes
    db.add(row)
    await db.flush()
    return _result(row)


async def commit_media_bytes(
    db: AsyncSession, account_uid: UUID, request_uid: UUID, *, verified_size_bytes: int,
) -> ReservationStatus:
    """Commit only bytes confirmed by the future storage/lifecycle coordinator.

    A returned state other than committed does NOT grant permission to publish.
    Previously admitted bytes can commit after a policy downgrade (unless expired).
    """
    _validate_bytes(verified_size_bytes, positive=True)
    await _policy(db)
    quota = await _account_quota(db, account_uid, create=False)
    row = await _reservation(db, account_uid, request_uid) if quota is not None else None
    if row is None:
        raise ReservationConflict("reservation not found")
    if row.size_bytes != verified_size_bytes:
        raise ReservationConflict("verified size does not match reservation")
    now = await _now(db)
    _finish(quota, row, "expired" if row.expires_at <= now else "committed", now)
    await db.flush()
    return _result(row)


async def release_media_reservation(
    db: AsyncSession, account_uid: UUID, request_uid: UUID,
) -> ReservationStatus:
    """Refund uncommitted reservation only; never remove committed-byte usage."""
    await _policy(db)
    quota = await _account_quota(db, account_uid, create=False)
    row = await _reservation(db, account_uid, request_uid) if quota is not None else None
    if row is None:
        raise ReservationConflict("reservation not found")
    now = await _now(db)
    _finish(quota, row, "expired" if row.expires_at <= now else "released", now)
    await db.flush()
    return _result(row)


async def expire_media_reservations(db: AsyncSession, account_uid: UUID, *, limit: int = _MAX_EXPIRY_BATCH) -> int:
    """Explicit bounded cleanup for a future worker, no scheduler is enabled here."""
    if type(limit) is not int or not 1 <= limit <= _MAX_EXPIRY_BATCH:
        raise ValueError("invalid expiry batch")
    await _policy(db)
    quota = await _account_quota(db, account_uid, create=False)
    if quota is None:
        return 0
    now = await _now(db)
    rows = (await db.execute(
        select(MediaUploadReservation).where(
            MediaUploadReservation.account_uid == account_uid,
            MediaUploadReservation.status == "pending",
            MediaUploadReservation.expires_at <= now,
        ).order_by(MediaUploadReservation.expires_at, MediaUploadReservation.request_uid)
        .limit(limit).with_for_update().execution_options(populate_existing=True)
    )).scalars().all()
    for row in rows:
        _finish(quota, row, "expired", now)
    await db.flush()
    return len(rows)
