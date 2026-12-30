"""Private asset lifecycle, actual PostgreSQL transactions and filesystem."""
import asyncio
from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

from sqlalchemy import delete, select, text

from components.identity.model import Account
from components.media.asset_model import MediaAsset
from components.media.asset_service import AssetUnavailable, LocalAssetUploads
from components.media.quota_model import MediaUploadReservation
from components.media.quota_service import (
    MediaAccountUnavailable, QuotaExceeded, ReservationConflict, get_quota_status,
    reserve_media_bytes, set_account_quota_override,
)
from components.model_registry import ensure_models_registered
from database import Database
from services.media_storage import LocalMediaStorage, ObjectMetadata, StorageIntegrityError
from settings import config


@unittest.skipUnless(os.getenv("PUBCHAT_MEDIA_QUOTA_POSTGRES") == "1", "isolated migrated PostgreSQL")
class MediaAssetPostgresIntegrationTests(unittest.TestCase):
    def test_asset_lifecycle_transactions_and_filesystem(self):
        self.assertIn(config.DB_NAME, {"chat_ci", "pubchat_media_quota_test"})
        self.assertIn(config.DB_HOST, {"127.0.0.1", "localhost", "postgres"})

        async def run(root):
            ensure_models_registered()
            a, b = uuid4(), uuid4()
            data = b"synthetic immutable image bytes"
            expected = ObjectMetadata(len(data), sha256(data).hexdigest())
            storage = LocalMediaStorage(root)
            with self.assertRaises(AssetUnavailable):
                LocalAssetUploads(storage)
            uploads = LocalAssetUploads(storage, enabled=True)

            async def txn(fn, *args, **kwargs):
                async with Database.sessionmaker()() as db, db.begin():
                    return await fn(db, *args, **kwargs)

            async def begin(account, uid, *, ttl=300, metadata=expected, purpose="post"):
                return await uploads.begin(account, uid, metadata, purpose=purpose,
                                           declared_mime="image/png", ttl_seconds=ttl)

            async def quota(account, used, reserved):
                status = await txn(get_quota_status, account)
                self.assertEqual((status.used_bytes, status.reserved_bytes), (used, reserved))

            async def key(account, uid):
                async with Database.sessionmaker()() as db:
                    asset = (await db.execute(select(MediaAsset).where(
                        MediaAsset.account_uid == account, MediaAsset.request_uid == uid,
                    ))).scalar_one()
                    return asset.storage_key

            async def expire(account, uid):
                # Move DB-clock lease into the past without a wall-clock delay.
                async with Database.sessionmaker()() as db, db.begin():
                    reservation = await db.get(MediaUploadReservation, (account, uid))
                    await db.execute(text(
                        "UPDATE media_upload_reservations SET created_at=clock_timestamp()-interval '2 seconds', "
                        "expires_at=clock_timestamp()-interval '1 second' "
                        "WHERE account_uid=:a AND request_uid=:r"
                    ), {"a": reservation.account_uid, "r": reservation.request_uid})

            async with Database.sessionmaker()() as db, db.begin():
                db.add_all([Account(uid=a), Account(uid=b)])

            try:
                # The default gate is not bypassed; independent owner quotas.
                await txn(set_account_quota_override, a, 0)
                with self.assertRaises(QuotaExceeded):
                    await begin(a, uuid4())
                await txn(set_account_quota_override, a, len(data) * 2)
                await txn(set_account_quota_override, b, len(data))
                uid = uuid4()
                first, replay = await asyncio.gather(begin(a, uid), begin(a, uid))
                self.assertEqual(first, replay)
                self.assertEqual(list(root.iterdir()), [])
                await quota(a, 0, len(data))
                with self.assertRaises(ReservationConflict):
                    await begin(a, uid, purpose="story")
                with self.assertRaises(AssetUnavailable):
                    await uploads.complete(b, uid, data)
                with self.assertRaises(AssetUnavailable):
                    await uploads.abort(b, uid)
                # Same UUID on another owner yields independent opaque asset key.
                other = await begin(b, uid)
                self.assertNotEqual(first.uid, other.uid)
                first_key, other_key = await key(a, uid), await key(b, uid)
                self.assertNotEqual(first_key, first.uid)
                self.assertNotEqual(first_key, other_key)
                self.assertEqual((await uploads.abort(b, uid)).status, "discarded")
                await quota(b, 0, 0)

                # Actual two-session simultaneous completion, one debit.
                done, again = await asyncio.gather(uploads.complete(a, uid, data),
                                                  uploads.complete(a, uid, data))
                self.assertEqual(done, again)
                self.assertEqual((done.status, done.reservation_status), ("quarantined", "committed"))
                self.assertEqual(storage.head(first_key), expected)
                await quota(a, len(data), 0)
                self.assertEqual(await uploads.abort(a, uid), done)
                with self.assertRaises(ReservationConflict):
                    await uploads.complete(a, uid, b"wrong")
                self.assertEqual(storage.head(first_key), expected)
                # Independent HEAD does not blindly trust previously committed metadata.
                (root / first_key.hex).write_bytes(b"fixture corruption")
                with self.assertRaises(StorageIntegrityError):
                    await uploads.complete(a, uid, data)
                await quota(a, len(data), 0)
                (root / first_key.hex).write_bytes(data)

                # Bytes mismatch, explicit failure and one refund.
                bad = uuid4()
                await begin(a, bad)
                bad_key = await key(a, bad)
                self.assertEqual((await uploads.complete(a, bad, data[:-1])).status, "discarded")
                self.assertIsNone(storage.head(bad_key))
                self.assertEqual((await begin(a, bad)).status, "discarded")
                await quota(a, len(data), 0)

                # Durable intent survives real storage put followed by DB rollback.
                orphan = uuid4()
                await begin(a, orphan)
                orphan_key = await key(a, orphan)
                async def fail_commit(*args, **kwargs):
                    raise RuntimeError("fixture failure before DB commit")
                with patch("components.media.asset_service.commit_media_bytes", side_effect=fail_commit):
                    with self.assertRaises(RuntimeError):
                        await uploads.complete(a, orphan, data)
                self.assertEqual(storage.head(orphan_key), expected)
                await quota(a, len(data), len(data))
                # Simulate private stage from process interruption; retry clears only own stage.
                stage = root / f".pending-{orphan_key.hex}-fixture"
                stage.write_bytes(b"partial")
                foreign_stage = root / f".pending-{other_key.hex}-fixture"
                foreign_stage.write_bytes(b"unrelated")
                self.assertEqual((await uploads.complete(a, orphan, data)).status, "quarantined")
                self.assertFalse(stage.exists())
                self.assertTrue(foreign_stage.exists())
                self.assertEqual(storage.head(orphan_key), expected)
                await quota(a, len(data) * 2, 0)
                with self.assertRaises(QuotaExceeded):
                    await begin(a, uuid4())

                # Independent owner's expiry/cleanup; reclaim orphan but never
                # touch a committed object's immutable key.
                exp = uuid4()
                await begin(b, exp)
                exp_key = await key(b, exp)
                storage.put(exp_key, BytesIO(data), expected)
                self.assertEqual((await uploads.abort(b, exp, expired_only=True)).status, "pending")
                self.assertEqual(storage.head(exp_key), expected)
                await expire(b, exp)
                expired, retry = await asyncio.gather(uploads.abort(b, exp, expired_only=True),
                                                       uploads.complete(b, exp, data))
                self.assertEqual(expired.status, "discarded")
                self.assertEqual(retry.reservation_status, "expired")
                self.assertIsNone(storage.head(exp_key))
                await quota(b, 0, 0)
                # Model a late object after DB connection loss during an old
                # writer. Discarded key never re-admits; repeated cleanup works.
                storage.put(exp_key, BytesIO(data), expected)
                self.assertEqual((await uploads.abort(b, exp)).status, "discarded")
                self.assertIsNone(storage.head(exp_key))
                await quota(b, 0, 0)

                # Same account: hold actual local put open, abort waits for SQL
                # lock, cannot delete object before complete commits.
                race = uuid4()
                await begin(b, race)
                race_key = await key(b, race)
                entered, proceed = threading.Event(), threading.Event()
                original_put = storage.put
                def delayed_put(*args):
                    entered.set()
                    if not proceed.wait(10):
                        raise RuntimeError("fixture lock timeout")
                    return original_put(*args)
                with patch.object(storage, "put", side_effect=delayed_put):
                    completing = asyncio.create_task(uploads.complete(b, race, data))
                    self.assertTrue(await asyncio.to_thread(entered.wait, 10))
                    aborting = asyncio.create_task(uploads.abort(b, race))
                    try:
                        await asyncio.sleep(.2)
                        self.assertFalse(aborting.done())
                    finally:
                        proceed.set()
                    completed, aborted = await asyncio.wait_for(asyncio.gather(completing, aborting), 10)
                self.assertEqual(completed, aborted)
                self.assertEqual(completed.status, "quarantined")
                self.assertEqual(storage.head(race_key), expected)
                await quota(b, len(data), 0)
                self.assertEqual(storage.head(first_key), expected)

                # Actual cancellation retains lock until worker finishes,
                # then a new retry reconciles the durable intent. Fresh quota.
                await txn(set_account_quota_override, b, len(data) * 2)
                cancel = uuid4()
                await begin(b, cancel)
                cancel_key = await key(b, cancel)
                entered.clear()
                proceed.clear()
                with patch.object(storage, "put", side_effect=delayed_put):
                    completing = asyncio.create_task(uploads.complete(b, cancel, data))
                    self.assertTrue(await asyncio.to_thread(entered.wait, 10))
                    completing.cancel()
                    aborted = asyncio.create_task(uploads.abort(b, cancel))
                    try:
                        await asyncio.sleep(.2)
                        self.assertFalse(aborted.done())
                    finally:
                        proceed.set()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(completing, 10)
                    self.assertEqual((await asyncio.wait_for(aborted, 10)).status, "discarded")
                self.assertIsNone(storage.head(cancel_key))
                await quota(b, len(data), 0)

                # Failure to delete does not erase the only recovery pointer.
                cleanup = uuid4()
                await begin(b, cleanup)
                cleanup_key = await key(b, cleanup)
                storage.put(cleanup_key, BytesIO(data), expected)
                with patch.object(storage, "discard_uncommitted", side_effect=OSError("fixture disk failure")):
                    with self.assertRaises(OSError):
                        await uploads.abort(b, cleanup)
                self.assertEqual(storage.head(cleanup_key), expected)
                await quota(b, len(data), len(data))
                self.assertEqual((await uploads.abort(b, cleanup)).status, "discarded")
                self.assertIsNone(storage.head(cleanup_key))
                await quota(b, len(data), 0)

                # Lease may expire during the filesystem operation, rather than
                # only before it starts. DB clock is checked again after put.
                slow = uuid4()
                await begin(b, slow, ttl=5)
                slow_key = await key(b, slow)
                entered.clear()
                proceed.clear()
                with patch.object(storage, "put", side_effect=delayed_put):
                    completing = asyncio.create_task(uploads.complete(b, slow, data))
                    self.assertTrue(await asyncio.to_thread(entered.wait, 10))
                    try:
                        await asyncio.sleep(5.1)
                    finally:
                        proceed.set()
                    result = await asyncio.wait_for(completing, 10)
                self.assertEqual((result.status, result.reservation_status), ("discarded", "expired"))
                self.assertIsNone(storage.head(slow_key))
                await quota(b, len(data), 0)

                # Revoke the account after reservation: complete fails closed,
                # maintenance abort can still remove noncommitted bytes.
                revoked = uuid4()
                await begin(b, revoked)
                revoked_key = await key(b, revoked)
                async with Database.sessionmaker()() as db, db.begin():
                    (await db.get(Account, b)).status = "disabled"
                with self.assertRaises(MediaAccountUnavailable):
                    await uploads.complete(b, revoked, data)
                self.assertIsNone(storage.head(revoked_key))
                self.assertEqual((await uploads.abort(b, revoked)).status, "discarded")
                async with Database.sessionmaker()() as db, db.begin():
                    (await db.get(Account, b)).status = "active"
                await quota(b, len(data), 0)

                # Existing unbound quota reservations cannot be appropriated.
                unbound = uuid4()
                await txn(reserve_media_bytes, b, unbound, 1, ttl_seconds=300)
                with self.assertRaises(ReservationConflict):
                    await begin(b, unbound, metadata=ObjectMetadata(1, sha256(b"x").hexdigest()))
            finally:
                # Only test assets and isolated filesystem; production deletion
                # is deliberately unavailable pending retention/refcount policy.
                async with Database.sessionmaker()() as db, db.begin():
                    await db.execute(delete(MediaAsset).where(MediaAsset.account_uid.in_([a, b])))
                    await db.execute(delete(Account).where(Account.uid.in_([a, b])))
                await Database.dispose()

        with tempfile.TemporaryDirectory() as folder:
            asyncio.run(run(Path(folder)))
