"""Opt-in internal LocalMediaStorage upload coordinator.

No public content route, ready state, download, or external provider. Its transactions
are separate from caller transactions, and a private root belongs exclusively
to this coordinator. Callers must derive account_uid from server identity.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from uuid import UUID, uuid4

from sqlalchemy import and_, or_, select
from sqlalchemy.engine import make_url

from components.identity.service import active_identity_session
from components.moderation.policy import assert_allowed
from components.media.asset_model import MediaAsset
from components.media.quota_model import MediaUploadReservation
from components.media.quota_service import (
    ReservationConflict, _account_quota, _now, _policy, _reservation,
    commit_media_bytes, release_media_reservation, reserve_media_bytes,
)
from database import Database
from services.media_storage import LocalMediaStorage, ObjectMetadata, StorageIntegrityError
from settings import config

# Bounded in-memory testable local slice; streaming/multipart admission later.
MAX_LOCAL_BYTES = 8 * 1024 * 1024
MAX_RECONCILE_BATCH = 32
DECLARED_MIMES = frozenset({"image/png", "image/jpeg", "image/webp", "video/mp4", "audio/mpeg"})


class AssetUnavailable(ValueError):
    pass


class AssetSessionUnavailable(ValueError):
    pass


async def _authorize_session(db, account_uid, session_uid, *, upload):
    # Internal lifecycle/expiry callers retain their existing contract.
    # The HTTP binding always supplies a validated, non-null session UID.
    if session_uid is None:
        return
    session = await active_identity_session(db, account_uid, session_uid, lock=True)
    if session is None or session.expires_at <= datetime.utcnow():
        raise AssetSessionUnavailable("current session unavailable")
    await assert_allowed(db, account_uid, "media.upload" if upload else "account.access")


@dataclass(frozen=True)
class AssetStatus:
    uid: UUID
    status: str
    reservation_status: str
    expires_at: datetime


@dataclass(frozen=True)
class ReconcileCursor:
    account_uid: UUID
    after_request_uid: UUID


@dataclass(frozen=True)
class ReconcileBatch:
    examined: int
    discarded: int
    protected: int
    next_cursor: ReconcileCursor | None


def _result(asset, reservation):
    return AssetStatus(asset.uid, asset.status, reservation.status, reservation.expires_at)


async def _locked(db, account_uid, request_uid, *, active_only):
    # Reuse the ledger lock ordering, including when there is no quota yet.
    await _policy(db)
    quota = await _account_quota(db, account_uid, create=False, active_only=active_only)
    row = await _reservation(db, account_uid, request_uid) if quota is not None else None
    asset = (await db.execute(
        select(MediaAsset).where(
            MediaAsset.account_uid == account_uid, MediaAsset.request_uid == request_uid,
        ).with_for_update().execution_options(populate_existing=True)
    )).scalar_one_or_none()
    return row, asset


async def _io_locked(operation, *args):
    """Keep SQL locks until the filesystem worker exits, even on cancellation."""
    task = asyncio.create_task(asyncio.to_thread(operation, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if task.done() and not task.cancelled():
            task.exception()  # retrieve failure, preserve caller cancellation
        raise


class LocalAssetUploads:
    def __init__(self, storage: LocalMediaStorage, *, enabled: bool = False):
        if enabled is not True:
            raise AssetUnavailable("internal asset uploads disabled")
        if not isinstance(storage, LocalMediaStorage):
            raise TypeError("only the provisioned local provider is supported")
        storage.ensure_disjoint(Path("static"), Path("uploads"), Path(config.MODERATION_MEDIA_ROOT))
        self.storage = storage

    @classmethod
    def from_local_test_settings(cls) -> LocalAssetUploads:
        """Use exactly the provisioned synthetic root, not a caller path."""
        if config.LOCAL_MEDIA_UPLOAD_API_ENABLED is not True:
            raise AssetUnavailable("local synthetic media lifecycle disabled")
        config.ensure_local_media_upload_settings()
        from components.message.e2ee_attachment import E2EE_ATTACHMENT_STORAGE_ROOT
        storage = LocalMediaStorage(Path(config.LOCAL_MEDIA_UPLOAD_ROOT))
        storage.ensure_disjoint(Path.cwd(), E2EE_ATTACHMENT_STORAGE_ROOT)
        return cls(storage, enabled=True)

    @classmethod
    async def reconcile_local_test_account(
        cls, account_uid: UUID, *, limit: int = MAX_RECONCILE_BATCH,
        cursor: ReconcileCursor | None = None,
    ) -> ReconcileBatch:
        """One explicit, bounded synthetic-only pass; no scheduler or public route.

        Cursor is scoped to the Account, and candidate reads take no locks. Each
        cleanup rechecks the durable state/lease using the established lock order.
        On failure, raise and let the caller replay the input cursor. Earlier
        committed cleanups are idempotent. Start each subsequent sweep at None to
        catch candidates newly expired or late writes behind a prior cursor.
        """
        if not isinstance(account_uid, UUID) or type(limit) is not int or not 1 <= limit <= MAX_RECONCILE_BATCH:
            raise ValueError("invalid reconciliation scope or batch")
        if cursor is not None and (not isinstance(cursor, ReconcileCursor) or
                                   cursor.account_uid != account_uid or
                                   not isinstance(cursor.after_request_uid, UUID)):
            raise ValueError("reconciliation cursor does not match Account")
        uploads = cls.from_local_test_settings()
        # Do not use a previously bound engine from another configuration even
        # if the current settings describe a synthetic database.
        if Database.get_engine().url != make_url(config.database_url(async_mode=True)):
            raise AssetUnavailable("local synthetic media database mismatch")
        async with asyncio.timeout(10):
            async with Database.sessionmaker()() as db:
                now = await _now(db)
                reservation = MediaUploadReservation
                candidates = select(MediaAsset.request_uid).join(
                    reservation, and_(reservation.account_uid == MediaAsset.account_uid,
                                      reservation.request_uid == MediaAsset.request_uid),
                ).where(
                    MediaAsset.account_uid == account_uid,
                    MediaAsset.status.in_(("pending", "discarded")),
                    or_(reservation.status.in_(("released", "expired")),
                        and_(reservation.status == "pending", reservation.expires_at <= now)),
                )
                if cursor is not None:
                    candidates = candidates.where(MediaAsset.request_uid > cursor.after_request_uid)
                rows = (await db.execute(candidates.order_by(MediaAsset.request_uid).limit(limit + 1))).scalars().all()
        # Separate transactions; never lock the entire discovery batch. An
        # already-running writer may finish before our abort obtains its lock.
        discarded = 0
        for uid in rows[:limit]:
            async with asyncio.timeout(10):
                state = await uploads.abort(account_uid, uid, expired_only=True)
            if state.status == "discarded" and state.reservation_status in {"released", "expired"}:
                discarded += 1
        examined = min(len(rows), limit)
        continuation = ReconcileCursor(account_uid, rows[limit - 1]) if len(rows) > limit else None
        return ReconcileBatch(examined, discarded, examined - discarded, continuation)

    async def begin(self, account_uid: UUID, request_uid: UUID, expected: ObjectMetadata, *,
                    purpose: str, declared_mime: str, ttl_seconds: int,
                    session_uid: UUID | None = None) -> AssetStatus:
        if not isinstance(expected, ObjectMetadata) or expected.size > MAX_LOCAL_BYTES:
            raise ValueError("invalid bounded local upload size")
        if purpose not in {"post", "story", "reel"} or declared_mime not in DECLARED_MIMES:
            raise ValueError("unsupported declared asset type")
        if not isinstance(account_uid, UUID) or not isinstance(request_uid, UUID):
            raise ValueError("invalid upload identity")
        async with Database.sessionmaker()() as db, db.begin():
            reservation, asset = await _locked(db, account_uid, request_uid, active_only=True)
            await _authorize_session(db, account_uid, session_uid, upload=True)
            if asset is not None:
                if (asset.size_bytes, asset.sha256, asset.purpose, asset.declared_mime) != (
                    expected.size, expected.sha256, purpose, declared_mime,
                ):
                    raise ReservationConflict("request UID has different asset metadata")
                # Existing terminal attempts never re-admit.
                if asset.status == "pending" and (reservation.status != "pending" or
                                                  reservation.expires_at <= await _now(db)):
                    return await self._discard(db, asset, reservation)
                return _result(asset, reservation)
            if reservation is not None:
                raise ReservationConflict("reservation is already allocated")
            state = await reserve_media_bytes(db, account_uid, request_uid, expected.size,
                                              ttl_seconds=ttl_seconds)
            asset = MediaAsset(
                uid=uuid4(), account_uid=account_uid, request_uid=request_uid, storage_key=uuid4(),
                size_bytes=expected.size, sha256=expected.sha256, purpose=purpose,
                declared_mime=declared_mime, status="pending",
            )
            db.add(asset)
            await db.flush()
            return _result(asset, state)

    async def _discard(self, db, asset, reservation):
        if asset.status == "quarantined" or reservation.status == "committed":
            raise ReservationConflict("committed assets cannot be discarded")
        # Delete only this durable intent's opaque key and its staged files.
        # If cleanup fails, rollback, retain the intent, and retry explicitly.
        await _io_locked(self.storage.discard_uncommitted, asset.storage_key)
        state = await release_media_reservation(db, asset.account_uid, asset.request_uid)
        asset.status = "discarded"
        await db.flush()
        return _result(asset, state)

    async def expected_size(self, account_uid: UUID, request_uid: UUID, *, session_uid: UUID) -> int:
        """Owner-only admission check before buffering bounded HTTP bytes."""
        if not isinstance(session_uid, UUID):
            raise AssetSessionUnavailable("current session unavailable")
        async with Database.sessionmaker()() as db, db.begin():
            _, asset = await _locked(db, account_uid, request_uid, active_only=True)
            await _authorize_session(db, account_uid, session_uid, upload=True)
            if asset is None:
                raise AssetUnavailable("upload unavailable")
            return asset.size_bytes

    async def complete(self, account_uid: UUID, request_uid: UUID, data: bytes, *,
                       session_uid: UUID | None = None) -> AssetStatus:
        if type(data) is not bytes or len(data) > MAX_LOCAL_BYTES:
            raise ValueError("expected bounded bytes")
        async with Database.sessionmaker()() as db, db.begin():
            reservation, asset = await _locked(db, account_uid, request_uid, active_only=True)
            await _authorize_session(db, account_uid, session_uid, upload=True)
            if asset is None:
                raise AssetUnavailable("upload unavailable")
            expected = ObjectMetadata(asset.size_bytes, asset.sha256)
            if asset.status == "quarantined":
                if reservation.status != "committed":
                    raise ReservationConflict("asset accounting mismatch")
                if len(data) != expected.size or sha256(data).hexdigest() != expected.sha256:
                    raise ReservationConflict("request UID has different bytes")
                if await _io_locked(self.storage.head, asset.storage_key) != expected:
                    raise StorageIntegrityError("committed asset integrity mismatch")
                return _result(asset, reservation)
            if asset.status == "discarded":
                # A DB disconnect can release the DB lock before an old
                # writer exits. A discarded key is never re-admitted; retry
                # cleanup rather than treating late bytes as unreachable.
                return await self._discard(db, asset, reservation)
            if reservation.status != "pending" or reservation.expires_at <= await _now(db):
                return await self._discard(db, asset, reservation)

            storage_key = asset.storage_key

            def write_verified():
                # A crash can leave a private stage belonging to this intent.
                # No other writer may touch its key while our DB locks are held.
                self.storage.discard_stages(storage_key)
                self.storage.put(storage_key, BytesIO(data), expected)
                if self.storage.head(storage_key) != expected:
                    raise StorageIntegrityError("stored asset integrity mismatch")

            try:
                await _io_locked(write_verified)
            except (OSError, StorageIntegrityError):
                return await self._discard(db, asset, reservation)
            # DB wall clock checked AGAIN after local I/O. If the lease expired,
            # the quota ledger refuses commit; remove the now-unusable object.
            # The session lock prevents concurrent revocation from overtaking
            # this transaction; a wall-clock expiry during I/O still fails
            # closed. Durable pending intent permits internal cleanup/retry.
            await _authorize_session(db, account_uid, session_uid, upload=True)
            state = await commit_media_bytes(db, account_uid, request_uid,
                                             verified_size_bytes=expected.size)
            if state.status != "committed":
                return await self._discard(db, asset, state)
            asset.status = "quarantined"
            await db.flush()
            return _result(asset, state)

    async def abort(self, account_uid: UUID, request_uid: UUID, *, expired_only: bool = False,
                    session_uid: UUID | None = None) -> AssetStatus:
        async with Database.sessionmaker()() as db, db.begin():
            reservation, asset = await _locked(db, account_uid, request_uid, active_only=session_uid is not None)
            # Aborting one's pending intent is not a new upload; media.upload
            # sanctions still cannot create/complete assets. Account access
            # sanctions and session revocation prohibit even this HTTP action.
            await _authorize_session(db, account_uid, session_uid, upload=False)
            if asset is None:
                raise AssetUnavailable("upload unavailable")
            if asset.status == "quarantined":
                return _result(asset, reservation)
            if expired_only and reservation.status == "pending" and reservation.expires_at > await _now(db):
                # Even a contradictory discarded asset with a live pending
                # reservation must not be touched by an expiry-only sweep.
                return _result(asset, reservation)
            return await self._discard(db, asset, reservation)
