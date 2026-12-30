"""Admin settings over the existing quota ledger; caller owns transaction.

All settings writes serialize on the same exclusive policy lock, including
Account overrides. Reservations retain their existing shared policy -> Account
lock order and are neither modified nor cancelled by settings administration.
"""
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from components.identity.model import Account, AccountRole, PlatformRole
from components.media.quota_model import MediaQuotaAudit
from components.media.quota_service import (
    _account_quota, _policy, _status, set_account_quota_override, set_default_quota,
)


async def _ensure_admin(db: AsyncSession, actor_uid: UUID, *, lock: bool) -> None:
    # Dependency checks the authenticated Account from server-side RBAC.
    # Recheck after the policy lock, and keep role/account stable over mutation.
    query = select(Account).where(Account.uid == actor_uid)
    if lock:
        query = query.with_for_update()
    actor = (await db.execute(query.execution_options(populate_existing=True))).scalar_one_or_none()
    role_query = (
        select(AccountRole.role_id).join(PlatformRole, PlatformRole.id == AccountRole.role_id)
        .where(AccountRole.account_uid == actor_uid, PlatformRole.name == "admin")
    )
    if lock:
        role_query = role_query.with_for_update(read=True, of=(AccountRole, PlatformRole))
    if (actor is None or actor.status != "active" or actor.deleted_at is not None
            or (await db.execute(role_query)).scalar_one_or_none() is None):
        raise HTTPException(403, detail={"error_type": "admin_required"})


async def _audits(db: AsyncSession, target_uid: UUID | None, *, limit: int = 20) -> list:
    query = select(MediaQuotaAudit).where(
        MediaQuotaAudit.scope == ("default" if target_uid is None else "account"),
        MediaQuotaAudit.target_account_uid == target_uid,
    ).order_by(MediaQuotaAudit.uid.desc()).limit(limit)
    return list((await db.execute(query)).scalars())


def _bytes(value: int | None) -> str | None:
    # JSON integers may be rounded by JS above 2**53; decimal strings are exact.
    return str(value) if value is not None else None


def _event(row) -> dict:
    return {
        "revision": str(row.uid),
        "actor_account_uid": str(row.actor_account_uid) if row.actor_account_uid else None,
        "old_limit_bytes": _bytes(row.old_limit_bytes),
        "new_limit_bytes": _bytes(row.new_limit_bytes),
        "created_at": row.created_at.isoformat(),
    }


async def _read_under_lock(db, policy, target_uid):
    if target_uid is not None:
        quota = await _account_quota(db, target_uid, create=False, active_only=True)
    else:
        quota = None
    default_events = await _audits(db, None, limit=1 if target_uid else 20)
    events = await _audits(db, target_uid) if target_uid else default_events
    status = _status(policy, quota)
    return {
        "target_account_uid": str(target_uid) if target_uid else None,
        "default_revision": str(default_events[0].uid) if default_events else "0",
        "revision": str(events[0].uid) if events else "0",
        "default_limit_bytes": _bytes(policy.default_limit_bytes),
        "configured_limit_bytes": _bytes(quota.limit_override_bytes if quota else None) if target_uid else _bytes(policy.default_limit_bytes),
        "effective_limit_bytes": _bytes(status.limit_bytes),
        "used_bytes": _bytes(status.used_bytes) if target_uid else None,
        "reserved_bytes": _bytes(status.reserved_bytes) if target_uid else None,
        "remaining_bytes": _bytes(status.remaining_bytes) if target_uid else None,
        "audit": [_event(row) for row in events],
    }


async def read_admin_quota(db: AsyncSession, actor_uid: UUID, target_uid: UUID | None = None) -> dict:
    policy = await _policy(db)
    # Stabilize both Accounts before checking the live role. Two admin reads of
    # one another's quota must acquire these rows in the same order, not
    # actor->target in opposite orders. Keep the existing policy-first order.
    accounts = [actor_uid] if target_uid is None else [actor_uid, target_uid]
    await db.execute(select(Account.uid).where(Account.uid.in_(accounts))
                     .order_by(Account.uid).with_for_update())
    await _ensure_admin(db, actor_uid, lock=True)
    return await _read_under_lock(db, policy, target_uid)


async def update_admin_quota(
    db: AsyncSession, actor_uid: UUID, target_uid: UUID | None, limit: int | None,
    expected_revision: str, expected_default_revision: str,
) -> dict:
    policy = await _policy(db, exclusive=True)
    await _ensure_admin(db, actor_uid, lock=True)
    previous = await _read_under_lock(db, policy, target_uid)
    if (previous["revision"], previous["default_revision"]) != (expected_revision, expected_default_revision):
        raise HTTPException(409, detail={"error_type": "media_quota_revision_conflict"})
    if previous["configured_limit_bytes"] == _bytes(limit):
        return previous
    if target_uid is None:
        await set_default_quota(db, limit)
    else:
        await set_account_quota_override(db, target_uid, limit)
    db.add(MediaQuotaAudit(
        scope="account" if target_uid else "default",
        actor_account_uid=actor_uid,
        target_account_uid=target_uid,
        old_limit_bytes=int(previous["configured_limit_bytes"]) if previous["configured_limit_bytes"] is not None else None,
        new_limit_bytes=limit,
    ))
    await db.flush()
    return await _read_under_lock(db, policy, target_uid)
