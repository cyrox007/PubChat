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

    def test_synthetic_reconciliation_bounded_retries_and_races(self):
        from uuid import UUID
        from components.media import asset_service
        from components.media.asset_service import ReconcileCursor
        from components.media.quota_service import expire_media_reservations

        self.assertIn(config.DB_NAME, {"chat_ci", "pubchat_media_quota_test"})
        self.assertIn(config.DB_HOST, {"127.0.0.1", "localhost"})
        a, b = uuid4(), uuid4()
        data = b"synthetic reconciliation bytes"
        expected = ObjectMetadata(len(data), sha256(data).hexdigest())
        uids = [UUID(int=i) for i in range(1, 10)]
        expired, late, committed, active, released, failure, race, cancelled, unbound = uids

        async def run(root):
            ensure_models_registered()
            storage = LocalMediaStorage(root)
            uploads = LocalAssetUploads(storage, enabled=True)
            sweep = LocalAssetUploads.reconcile_local_test_account
            async def txn(fn,*args,**kwargs):
                async with Database.sessionmaker()() as db,db.begin():
                    return await fn(db,*args,**kwargs)
            async def create(owner, uid, ttl=300):
                return await uploads.begin(owner,uid,expected,purpose="post",declared_mime="image/png",ttl_seconds=ttl)
            async def asset(owner, uid):
                async with Database.sessionmaker()() as db:
                    return (await db.execute(select(MediaAsset).where(MediaAsset.account_uid==owner,
                                                                     MediaAsset.request_uid==uid))).scalar_one()
            async def quota(owner, used, reserved):
                q = await txn(get_quota_status, owner)
                self.assertEqual((q.used_bytes,q.reserved_bytes),(used*len(data),reserved*len(data)))
            async def expire(owner,uid):
                async with Database.sessionmaker()() as db, db.begin():
                    await db.execute(text("UPDATE media_upload_reservations SET created_at=clock_timestamp()-interval '2 seconds', expires_at=clock_timestamp()-interval '1 second' WHERE account_uid=:a AND request_uid=:r"),{"a":owner,"r":uid})
            async def orphan(owner,uid):
                obj = await asset(owner,uid)
                storage.put(obj.storage_key,BytesIO(data),expected)
                return obj.storage_key

            async with Database.sessionmaker()() as db,db.begin():
                db.add_all([Account(uid=a),Account(uid=b)])
            try:
                for owner in [a,b]:
                    await txn(set_account_quota_override,owner,100*len(data))
                for uid in [expired,late,committed,active,released,failure]:
                    await create(a,uid)
                await create(b,expired)
                await expire(a,expired)
                await expire(a,released)
                await expire(b,expired)
                await txn(expire_media_reservations,a,limit=1)  # independently terminal ledger state
                await uploads.abort(a,late)
                await uploads.complete(a,committed,data)
                keys = {uid:await orphan(a,uid) for uid in [expired,late,active,released,failure]}
                committed_key=(await asset(a,committed)).storage_key
                foreign_key=await orphan(b,expired)
                arbitrary_key=uuid4()
                storage.put(arbitrary_key,BytesIO(data),expected)
                stage=root/f".pending-{keys[expired].hex}-crash"
                stage.write_bytes(data)
                await quota(a,1,3)
                await quota(b,0,1)

                with patch.object(config,"LOCAL_MEDIA_UPLOAD_API_ENABLED",False):
                    with self.assertRaises(AssetUnavailable):
                        await sweep(a)
                with patch.object(config,"LOCAL_MEDIA_UPLOAD_API_ENABLED",True), \
                     patch.object(config,"LOCAL_MEDIA_UPLOAD_ROOT",str(root)), \
                     patch.object(config,"DEBUG",True), \
                     patch.object(config,"SERVER_ADDR","127.0.0.1"), \
                     patch.object(config,"FRONTEND_URL",["http://127.0.0.1:4173"]), \
                     patch.dict(os.environ,{"SERVER_HOST":"127.0.0.1"}):
                    for bad in [0,33,True]:
                        with self.assertRaises(ValueError):
                            await sweep(a,limit=bad)
                    with patch.object(config,"DEBUG",False):
                        with self.assertRaises(RuntimeError):
                            await sweep(a)
                    with self.assertRaises(ValueError):
                        await sweep(a,cursor=ReconcileCursor(b,expired))
                    with patch.object(config,"DB_PORT",int(config.DB_PORT)+1):
                        with self.assertRaises(AssetUnavailable):
                            await sweep(a)
                    first=await sweep(a,limit=1)
                    self.assertEqual((first.examined,first.discarded,first.protected),(1,1,0))
                    self.assertEqual(first.next_cursor,ReconcileCursor(a,expired))
                    self.assertIsNone(storage.head(keys[expired]))
                    self.assertFalse(stage.exists())
                    second=await sweep(a,limit=1,cursor=first.next_cursor)
                    self.assertEqual(second.next_cursor,ReconcileCursor(a,late))
                    self.assertIsNone(storage.head(keys[late]))
                    # Late DB-disconnect writer after previous sweep. Restarting
                    # at None later reclaims its exact never-reused key.
                    storage.put(keys[late],BytesIO(data),expected)
                    third=await sweep(a,limit=1,cursor=second.next_cursor)
                    self.assertIsNone(third.next_cursor)
                    self.assertEqual(third.discarded,1)
                    self.assertIsNone(storage.head(keys[released]))
                    self.assertEqual(storage.head(keys[active]),expected)
                    self.assertEqual(storage.head(committed_key),expected)
                    self.assertEqual(storage.head(foreign_key),expected)
                    self.assertEqual(storage.head(arbitrary_key),expected)
                    await quota(a,1,2)
                    # Contradictory status with a still-live reservation is not
                    # a deletion authorization. Only synthetic fixture changes.
                    async with Database.sessionmaker()() as db,db.begin():
                        row=(await db.execute(select(MediaAsset).where(MediaAsset.account_uid==a,MediaAsset.request_uid==active))).scalar_one()
                        row.status="discarded"
                    self.assertEqual((await sweep(a,cursor=ReconcileCursor(a,committed))).examined,1)
                    self.assertEqual((await uploads.abort(a,active,expired_only=True)).reservation_status,"pending")
                    self.assertEqual(storage.head(keys[active]),expected)
                    async with Database.sessionmaker()() as db,db.begin():
                        row=(await db.execute(select(MediaAsset).where(MediaAsset.account_uid==a,MediaAsset.request_uid==active))).scalar_one()
                        row.status="pending"
                    # Actual cleanup failure leaves accounting pending; DB rollback
                    # after successful filesystem deletion also remains retryable.
                    await expire(a,failure)
                    with patch.object(LocalMediaStorage,"discard_uncommitted",side_effect=OSError("synthetic failure")):
                        with self.assertRaises(OSError):
                            await sweep(a,cursor=ReconcileCursor(a,released))
                    self.assertEqual(storage.head(keys[failure]),expected)
                    await quota(a,1,2)
                    with patch.object(asset_service,"release_media_reservation",side_effect=RuntimeError("synthetic rollback")):
                        with self.assertRaises(RuntimeError):
                            await sweep(a,cursor=ReconcileCursor(a,released))
                    self.assertIsNone(storage.head(keys[failure]))
                    self.assertEqual((await asset(a,failure)).status,"pending")
                    await quota(a,1,2)
                    # Two independent sweeps choose the same candidates and run
                    # through normal locks. Neither refunds twice.
                    await asyncio.gather(sweep(a),sweep(a))
                    self.assertIsNone(storage.head(keys[late]))
                    await quota(a,1,1)
                    await quota(b,0,1)
                    self.assertEqual(storage.head(foreign_key),expected)

                    # Writer commits ledger before lease expiry but DB transaction
                    # is not yet visible. Discovery reads stale pending after the
                    # deadline; normal abort lock must observe quarantined/committed.
                    await create(a,race,ttl=2)
                    original_commit=asset_service.commit_media_bytes
                    original_abort=LocalAssetUploads.abort
                    writer_ready, release_writer, abort_entered=asyncio.Event(),asyncio.Event(),asyncio.Event()
                    async def held_commit(*args,**kwargs):
                        state=await original_commit(*args,**kwargs)
                        self.assertEqual(state.status,"committed")
                        writer_ready.set()
                        await release_writer.wait()
                        return state
                    async def observed_abort(self_,owner,uid,**kw):
                        if uid==race:
                            abort_entered.set()
                        return await original_abort(self_,owner,uid,**kw)
                    with patch.object(asset_service,"commit_media_bytes",held_commit), patch.object(LocalAssetUploads,"abort",observed_abort):
                        writing=asyncio.create_task(uploads.complete(a,race,data))
                        try:
                            await asyncio.wait_for(writer_ready.wait(),5)
                            await asyncio.sleep(2.1)
                            scanning=asyncio.create_task(sweep(a,cursor=ReconcileCursor(a,failure)))
                            try:
                                await asyncio.wait_for(abort_entered.wait(),5)
                                self.assertFalse(scanning.done())
                            finally:
                                release_writer.set()
                            self.assertEqual((await asyncio.wait_for(writing,5)).status,"quarantined")
                            report=await asyncio.wait_for(scanning,5)
                            self.assertEqual((report.examined,report.discarded,report.protected),(1,0,1))
                        finally:
                            release_writer.set()
                            await asyncio.gather(writing,return_exceptions=True)
                    race_key=(await asset(a,race)).storage_key
                    self.assertEqual(storage.head(race_key),expected)
                    await quota(a,2,1)

                    # Cancellation waits for the real filesystem worker and
                    # retains durable pending state until idempotent retry.
                    await create(a,cancelled)
                    await expire(a,cancelled)
                    cancelled_key=await orphan(a,cancelled)
                    worker_entered, release_worker=threading.Event(),threading.Event()
                    original_discard=LocalMediaStorage.discard_uncommitted
                    def held_discard(self_,key):
                        if key==cancelled_key:
                            worker_entered.set()
                            if not release_worker.wait(5):
                                raise RuntimeError("synthetic worker timeout")
                        return original_discard(self_,key)
                    with patch.object(LocalMediaStorage,"discard_uncommitted",held_discard):
                        cleanup=asyncio.create_task(sweep(a,cursor=ReconcileCursor(a,race)))
                        try:
                            self.assertTrue(await asyncio.to_thread(worker_entered.wait,5))
                            cleanup.cancel()
                            await asyncio.sleep(0.05)
                            self.assertFalse(cleanup.done())
                        finally:
                            release_worker.set()
                        with self.assertRaises(asyncio.CancelledError):
                            await cleanup
                    self.assertEqual((await asset(a,cancelled)).status,"pending")
                    await quota(a,2,2)
                    await sweep(a,cursor=ReconcileCursor(a,race))
                    self.assertIsNone(storage.head(cancelled_key))
                    await quota(a,2,1)
                    await txn(reserve_media_bytes,a,unbound,len(data),ttl_seconds=300)
                    await expire(a,unbound)
                    self.assertEqual((await sweep(a,cursor=ReconcileCursor(a,cancelled))).examined,0)
                    await quota(a,2,2)  # independently unbound ledger untouched
                    await sweep(b)
                    self.assertIsNone(storage.head(foreign_key))
                    await quota(b,0,0)
                    self.assertEqual(storage.head(committed_key),expected)
                    self.assertEqual(storage.head(race_key),expected)
                    self.assertEqual(storage.head(keys[active]),expected)
                    self.assertEqual(storage.head(arbitrary_key),expected)
                    print("LOCAL_MEDIA_RECONCILE_PASS scoped keyset, late orphan, rollback/retry, concurrent commit, cancellation, no committed deletion")
            finally:
                async with Database.sessionmaker()() as db,db.begin():
                    await db.execute(delete(MediaAsset).where(MediaAsset.account_uid.in_([a,b])))
                    await db.execute(delete(Account).where(Account.uid.in_([a,b])))
                await Database.dispose()
        with tempfile.TemporaryDirectory() as folder:
            asyncio.run(run(Path(folder)))

    def test_synthetic_local_http_binding_real_uvicorn_redis_and_fs(self):
        import json
        import socket
        import subprocess
        import sys
        import time
        from datetime import datetime, timedelta

        import httpx
        from redis.asyncio import Redis

        from components.identity.model import IdentitySession
        from components.moderation.model import PlatformRestriction
        from tests.test_production_reload_integration import _stop_server
        from utils.jwt import create_access_token

        self.assertIn(config.DB_NAME, {"chat_ci", "pubchat_media_quota_test"})
        self.assertIn(config.DB_HOST, {"127.0.0.1", "localhost"})
        self.assertTrue(config._local_upload_loopback(__import__("urllib.parse", fromlist=["urlsplit"]).urlsplit(config.REDIS_URL).hostname))
        backend = Path(__file__).resolve().parents[1]
        data = b"PUBCHAT_SYNTHETIC_MEDIA_BYTES_" + uuid4().hex.encode()
        digest = sha256(data).hexdigest()
        a, b, sid_a, sid_a2, sid_b, sid_expired = (uuid4() for _ in range(6))
        accounts = [a, b]
        tokens = [create_access_token({"user_uid":str(owner), "session_uid":str(sid)}) for owner,sid in
                  [(a,sid_a), (a,sid_a2), (b,sid_b), (a,sid_expired)]]

        async def run(root, port, process):
            ensure_models_registered()
            dbs = Database.sessionmaker()
            async def txn(fn,*args,**kwargs):
                async with dbs() as db,db.begin():
                    return await fn(db,*args,**kwargs)
            now = datetime.utcnow()
            async with dbs() as db,db.begin():
                db.add_all([Account(uid=i) for i in accounts])
                await db.flush()
                db.add_all([IdentitySession(uid=sid,account_uid=owner,
                                          refresh_token_hash=uuid4().hex+uuid4().hex,
                                          expires_at=now+timedelta(hours=1) if sid!=sid_expired else now-timedelta(seconds=1))
                            for owner,sid in [(a,sid_a),(a,sid_a2),(b,sid_b),(a,sid_expired)]])
            redis = Redis.from_url(config.REDIS_URL, decode_responses=True)
            bytekeys = [f"pubchat:rt:rate:media-upload-bytes:{uid}" for uid in accounts]
            requestkeys = [f"pubchat:rt:rate:local-media-upload-requests:{uid}" for uid in accounts]
            storage = LocalMediaStorage(root)
            private_markers = [data.decode(), digest, *tokens, str(root)]
            query_marker = "PUBCHAT_SYNTHETIC_QUERY_" + uuid4().hex
            private_markers.append(query_marker)

            async def quota(owner, used, reserved):
                q = await txn(get_quota_status, owner)
                self.assertEqual((q.used_bytes,q.reserved_bytes),(used,reserved))

            async def asset(owner, request_id):
                async with dbs() as db:
                    return (await db.execute(select(MediaAsset).where(
                        MediaAsset.account_uid==owner,MediaAsset.request_uid==request_id,
                    ))).scalar_one_or_none()

            path="/media/v1/local-uploads"
            def payload(request_id, *, size=len(data), checksum=digest, purpose="post"):
                return {"request_uid":str(request_id),"size_bytes":size,"sha256":checksum,
                        "purpose":purpose,"declared_mime":"image/png"}

            # Both clients are independent authentic sessions and cookie jars.
            try:
                await txn(set_account_quota_override,a, len(data)*10)
                await txn(set_account_quota_override,b, 0)
                url=f"http://127.0.0.1:{port}"
                async with httpx.AsyncClient(base_url=url,timeout=12,trust_env=False) as ca, \
                           httpx.AsyncClient(base_url=url,timeout=12,trust_env=False) as cb:
                    deadline=time.monotonic()+30
                    while time.monotonic()<deadline:
                        if process.poll() is not None:
                            self.fail("local Uvicorn exited before readiness")
                        try:
                            if (await ca.get("/health/ready")).status_code==200:
                                break
                        except httpx.HTTPError:
                            pass
                        await asyncio.sleep(.1)
                    else:
                        self.fail("local Uvicorn not ready")
                    self.assertTrue(await redis.ping())
                    csrf_a=(await ca.get("/csrf/get")).json()["csrf_token"]
                    csrf_b=(await cb.get("/csrf/get")).json()["csrf_token"]
                    private_markers.extend([csrf_a,csrf_b])
                    def headers(token,csrf=csrf_a):
                        return {"Authorization":"Bearer "+token,"X-CSRF-Token":csrf}
                    ha,h2,hb,hexp=headers(tokens[0]),headers(tokens[1]),headers(tokens[2],csrf_b),headers(tokens[3])

                    async def begin(client, auth, request_id, status=200, **kwargs):
                        r=await client.post(path,headers=auth,json=payload(request_id,**kwargs))
                        self.assertEqual(r.status_code,status, f"begin returned {r.status_code} not {status}")
                        if status==200:
                            self.assertEqual(r.headers.get("cache-control"),"no-store")
                            self.assertEqual(set(r.json()["asset"]),{"uid","status","reservation_status","expires_at"})
                            return r.json()["asset"]

                    async def complete(client, auth, request_id, value, status=200):
                        r=await client.put(path+"/"+str(request_id),headers={**auth,"Content-Type":"application/octet-stream"},content=value)
                        self.assertEqual(r.status_code,status, f"complete returned {r.status_code} not {status}")
                        if status in {200,409}:
                            return r.json()

                    async def abort(client, auth, request_id, status=200):
                        r=await client.post(path+"/"+str(request_id)+"/abort",headers=auth)
                        self.assertEqual(r.status_code,status, f"abort returned {r.status_code} not {status}")
                        if status==200:
                            return r.json()["asset"]

                    # No path/Account selector, no legacy or alternate session.
                    r=await ca.post(path,json=payload(uuid4()),headers={"X-CSRF-Token":csrf_a})
                    self.assertEqual(r.status_code,401)
                    await begin(ca,hexp,uuid4(),401)
                    await begin(ca,{**ha,"X-Forwarded-For":"127.0.0.1"},uuid4(),404)
                    await begin(ca,{**ha,"Forwarded":"for=127.0.0.1"},uuid4(),404)
                    await begin(ca,{**ha,"Host":"example.net"},uuid4(),404)
                    r=await ca.post(path,json=payload(uuid4()),headers={"Authorization":"Bearer "+tokens[0]})
                    self.assertEqual(r.status_code,403)
                    r=await ca.post(path,params={"test_query":query_marker},json={**payload(uuid4()),"account_uid":str(b)},headers=ha)
                    self.assertEqual(r.status_code,422)
                    r=await ca.post(path,content=b"X"*4097,headers={**ha,"Content-Type":"application/json"})
                    self.assertEqual(r.status_code,413)
                    async def large_json():
                        yield b"X"*4096
                        yield b"Y"
                    r=await ca.post(path,content=large_json(),headers={**ha,"Content-Type":"application/json"})
                    self.assertEqual(r.status_code,413)
                    await begin(cb,hb,uuid4(),507)
                    await quota(a,0,0);await quota(b,0,0)
                    self.assertEqual(list(root.iterdir()),[])

                    await txn(set_account_quota_override,b,len(data)*4)
                    req=uuid4()
                    one,two=await asyncio.gather(begin(ca,ha,req),begin(ca,ha,req))
                    self.assertEqual(one,two)
                    await quota(a,0,len(data))
                    await begin(ca,ha,req,409,purpose="story")
                    await complete(cb,hb,req,data,404)
                    await abort(cb,hb,req,404)
                    other=await begin(cb,hb,req)
                    self.assertNotEqual(one["uid"],other["uid"])
                    await abort(cb,hb,req)
                    await quota(b,0,0)
                    first_key=(await asset(a,req)).storage_key
                    private_markers.append(first_key.hex)
                    self.assertNotEqual(str(first_key),one["uid"])

                    saved,replayed=await asyncio.gather(complete(ca,ha,req,data),complete(ca,ha,req,data))
                    self.assertEqual(saved,replayed)
                    self.assertEqual(saved["asset"]["status"],"quarantined")
                    self.assertEqual(saved["asset"]["reservation_status"],"committed")
                    self.assertEqual(storage.head(first_key),ObjectMetadata(len(data),digest))
                    self.assertEqual(list(root.iterdir()),[root/first_key.hex])
                    self.assertFalse(first_key.hex in json.dumps(saved),"opaque locator in API response")
                    self.assertFalse(digest in json.dumps(saved),"hash in API response")
                    await quota(a,len(data),0)
                    self.assertEqual((await abort(ca,ha,req))["status"],"quarantined")
                    await complete(ca,ha,req,b"!"*len(data),409)
                    self.assertEqual(storage.head(first_key),ObjectMetadata(len(data),digest))
                    self.assertEqual((await ca.get(path+"/"+str(req),headers=ha)).status_code,405)
                    self.assertEqual((await ca.get("/uploads/"+first_key.hex,headers=ha)).status_code,404)

                    # True content mismatch is terminal; transport cap rejects
                    # before writing and keeps the durable pending retry.
                    wrong=uuid4()
                    await begin(ca,ha,wrong)
                    discarded=await complete(ca,ha,wrong,b"x"*len(data),409)
                    self.assertEqual(discarded["asset"]["status"],"discarded")
                    await quota(a,len(data),0)
                    self.assertEqual((await begin(ca,ha,wrong))["status"],"discarded")
                    over=uuid4()
                    await begin(ca,ha,over)
                    await complete(ca,ha,over,data+b"x",413)
                    async def over_stream():
                        yield data
                        yield b"x"
                    await complete(ca,ha,over,over_stream(),413)
                    await quota(a,len(data),len(data))
                    self.assertEqual((await abort(ca,ha,over))["status"],"discarded")
                    await quota(a,len(data),0)
                    short=uuid4()
                    await begin(ca,ha,short)
                    async def short_stream():
                        yield data[:-1]
                    self.assertEqual((await complete(ca,ha,short,short_stream(),409))["asset"]["status"],"discarded")
                    await quota(a,len(data),0)

                    # The actual Redis budget rejects before storage, including
                    # wrong-type Redis failure (no process-local fallback).
                    throttled=uuid4()
                    await begin(ca,ha,throttled)
                    await redis.set(bytekeys[0],config.MEDIA_UPLOAD_RATE_LIMIT_BYTES,ex=60)
                    await complete(ca,ha,throttled,data,429)
                    self.assertEqual((await asset(a,throttled)).status,"pending")
                    await redis.delete(bytekeys[0])
                    await abort(ca,ha,throttled)
                    await redis.delete(requestkeys[0])
                    await redis.rpush(requestkeys[0],"synthetic-wrong-type")
                    await begin(ca,ha,uuid4(),503)
                    await redis.delete(requestkeys[0])
                    await quota(a,len(data),0)

                    # A media.upload sanction is rechecked in the coordinator;
                    # cleanup of own uncommitted attempt is not a new upload.
                    blocked=uuid4()
                    await begin(ca,ha,blocked)
                    async with dbs() as db,db.begin():
                        restriction=PlatformRestriction(
                            target_account_uid=a,capability="media.upload",scope_type="platform",
                            reason_code="synthetic",public_explanation="Synthetic test",
                            actor_authority_level=100,target_authority_level=1,starts_at=datetime.utcnow(),
                        )
                        db.add(restriction)
                        await db.flush()
                        restriction_uid=restriction.uid
                    await begin(ca,ha,uuid4(),403)
                    await complete(ca,ha,blocked,data,403)
                    self.assertEqual((await abort(ca,ha,blocked))["status"],"discarded")
                    async with dbs() as db,db.begin():
                        (await db.get(PlatformRestriction,restriction_uid)).status="revoked"
                    await quota(a,len(data),0)

                    # Auth succeeds, actual bytes are admitted and stall in
                    # raw HTTP; revoke the session after distributed cost
                    # admission, then finish the body. The second in-tx check
                    # rejects before filesystem mutation.
                    revoked=uuid4()
                    await begin(ca,ha,revoked)
                    before=int(await redis.get(bytekeys[0]) or 0)
                    proceed=asyncio.Event()
                    async def held_body():
                        yield data[:1]
                        await proceed.wait()
                        yield data[1:]
                    in_flight=asyncio.create_task(complete(ca,ha,revoked,held_body(),401))
                    try:
                        for _ in range(100):
                            if int(await redis.get(bytekeys[0]) or 0)>=before+len(data):
                                break
                            await asyncio.sleep(.02)
                        else:
                            self.fail("upload did not reach actual Redis byte admission")
                        async with dbs() as db,db.begin():
                            (await db.get(IdentitySession,sid_a)).revoked_at=datetime.utcnow()
                    finally:
                        proceed.set()
                    await asyncio.wait_for(in_flight,10)
                    self.assertEqual((await asset(a,revoked)).status,"pending")
                    self.assertEqual(list(root.iterdir()),[root/first_key.hex])
                    await abort(ca,h2,revoked)
                    await quota(a,len(data),0)
                    await begin(ca,ha,uuid4(),401)
                    await quota(b,0,0)
                    self.assertEqual(storage.head(first_key),ObjectMetadata(len(data),digest))

                return private_markers
            finally:
                await redis.delete(*bytekeys,*requestkeys)
                await redis.aclose()
                async with dbs() as db,db.begin():
                    await db.execute(delete(MediaAsset).where(MediaAsset.account_uid.in_(accounts)))
                    await db.execute(delete(Account).where(Account.uid.in_(accounts)))
                await Database.dispose()

        with tempfile.TemporaryDirectory(prefix="pubchat-local-media-http-") as directory:
            base=Path(directory)
            work=base/"work"
            work.mkdir()
            (work/"static").mkdir(); (work/"uploads").mkdir()
            root=base/"private"
            root.mkdir(mode=0o700)
            with socket.socket() as listener:
                listener.bind(("127.0.0.1",0))
                port=listener.getsockname()[1]
            env=dict(os.environ,DEBUG="True",PYTHONPATH=str(backend),SERVER_HOST="127.0.0.1",
                     SERVER_ADDR="127.0.0.1",SERVER_PORT=str(port),PORT=str(port),
                     SERVER_HTTP_PROTOCOL="http://",FRONTEND_URL=f"http://127.0.0.1:{port}",
                     LOCAL_MEDIA_UPLOAD_API_ENABLED="true",LOCAL_MEDIA_UPLOAD_ROOT=str(root),
                     MODERATION_MEDIA_ROOT=str(work/"moderation_media"),
                     E2EE_ATTACHMENT_STORAGE_ROOT=str(work/"e2ee"))
            env.pop("UVICORN_FD",None)
            console=work/"console.log"
            with console.open("wb") as stream:
                # Use supported server logging/proxy options, but no
                # WatchFiles reloader in this isolated one-process test.
                launch = ("from run_server import build_server_options; import uvicorn; "
                          "options=build_server_options(); options['reload']=False; uvicorn.run('app:app', **options)")
                process=subprocess.Popen([sys.executable,"-c",launch],
                                         cwd=work,env=env,stdout=stream,stderr=subprocess.STDOUT,start_new_session=True)
                try:
                    markers=asyncio.run(run(root,port,process))
                finally:
                    _stop_server(process)
            logs=console.read_text(errors="replace")+"".join(p.read_text(errors="replace") for p in work.glob("app.log*"))
            labels = ("bytes","sha256","access_a","access_a2","access_b","access_expired","root_path",
                      "query","csrf_a","csrf_b","opaque_key")
            self.assertEqual(len(labels),len(markers))
            # The test alone knows the private key from its independent DB
            # inspection and deliberately submits it as a caller-controlled
            # public static probe. Existing access logging retains the path.
            # Require exactly that 404 echo, and zero occurrences anywhere
            # else (in particular the actual local-upload routes).
            probe_key=markers[-1]
            probe_lines=[line for line in logs.splitlines() if probe_key in line]
            self.assertEqual(len(probe_lines),1,"opaque key appeared outside intentional static probe")
            self.assertTrue(f'GET /uploads/{probe_key} HTTP/1.1" 404' in probe_lines[0],
                            "opaque key did not occur solely in intentional caller-supplied static 404")
            self.assertFalse(any(marker in probe_lines[0] for marker in markers[:-1]),
                             "another synthetic marker present in static probe log")
            normal_logs="\n".join(line for line in logs.splitlines() if line != probe_lines[0])
            leaked = [(label,normal_logs.count(marker)) for label,marker in zip(labels,markers) if marker in normal_logs]
            self.assertEqual(leaked, [], "synthetic marker categories present outside caller-supplied 404; values omitted")
            print("LOCAL_MEDIA_HTTP_PASS "+json.dumps({"owner_isolation":True,"quarantined_only":True,
                  "redis_rate":True,"session_revoked_after_body_admission":True,"normal_upload_logs_redacted":True,
                  "caller_supplied_static_404_echo":True}))
