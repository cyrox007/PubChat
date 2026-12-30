import asyncio
from datetime import datetime, timedelta
import os
import unittest
from uuid import uuid4

from sqlalchemy import delete, func, select, text

from components.identity.model import Account, IdentitySession, Persona
from components.media.quota_model import AccountMediaQuota, MediaQuotaPolicy, MediaUploadReservation
from components.media.quota_service import (
    QuotaExceeded, QuotaNotConfigured, ReservationConflict,
    commit_media_bytes, expire_media_reservations, get_quota_status,
    release_media_reservation, reserve_media_bytes, set_account_quota_override, set_default_quota,
)
from components.model_registry import ensure_models_registered
from database import Database
from settings import config


@unittest.skipUnless(
    os.getenv("PUBCHAT_MEDIA_QUOTA_POSTGRES") == "1",
    "Needs an isolated migrated PostgreSQL media-quota fixture",
)
class MediaQuotaPostgresIntegrationTests(unittest.TestCase):
    def test_account_reservation_concurrency_and_lifecycle(self):
        # Even with the opt-in flag, do not mutate a normal application database.
        self.assertIn(config.DB_NAME, {"chat_ci", "pubchat_media_quota_test"})

        async def run():
            ensure_models_registered()
            a, b = uuid4(), uuid4()
            p1, p2 = uuid4(), uuid4()
            request, released, expired, expired_commit = (uuid4() for _ in range(4))

            async def txn(operation, *args, **kwargs):
                async with Database.sessionmaker()() as db:
                    async with db.begin():
                        return await operation(db, *args, **kwargs)

            async def quota(account, expected):
                value = await txn(get_quota_status, account)
                self.assertEqual(
                    (value.limit_bytes, value.used_bytes, value.reserved_bytes, value.remaining_bytes), expected,
                )

            async def reserve(account, uid, size):
                return await txn(reserve_media_bytes, account, uid, size, ttl_seconds=300)

            async def commit(account, uid, size):
                return await txn(commit_media_bytes, account, uid, verified_size_bytes=size)

            async with Database.sessionmaker()() as db:
                original = (await db.get(MediaQuotaPolicy, 1)).default_limit_bytes
                db.add_all([Account(uid=a), Account(uid=b)])
                await db.flush()
                db.add_all([
                    Persona(uid=p1, account_uid=a, handle=f"qa-{p1.hex[:12]}", display_name="Quota One"),
                    Persona(uid=p2, account_uid=a, handle=f"qa-{p2.hex[:12]}", display_name="Quota Two", is_primary=False),
                ])
                await db.commit()

            try:
                # Missing configuration is not an unlimited default.
                await txn(set_default_quota, None)
                await quota(a, (None, 0, 0, 0))
                with self.assertRaises(QuotaNotConfigured):
                    await reserve(a, request, 1)

                await txn(set_default_quota, 3)
                original_reservation = await reserve(a, request, 2)
                self.assertEqual(original_reservation.status, "pending")
                replay = await reserve(a, request, 2)
                self.assertEqual(replay, original_reservation)
                with self.assertRaises(ReservationConflict):
                    await reserve(a, request, 1)
                with self.assertRaises(ReservationConflict):
                    await commit(a, request, 1)
                await quota(a, (3, 0, 2, 1))
                with self.assertRaises(ReservationConflict):
                    await commit(b, request, 2)
                self.assertEqual((await commit(a, request, 2)).status, "committed")
                self.assertEqual((await commit(a, request, 2)).status, "committed")
                self.assertEqual((await txn(release_media_reservation, a, request)).status, "committed")
                await quota(a, (3, 2, 0, 1))

                # The two Persona fixtures resolve to one Account. Hold the
                # first last-byte admission open while the second session starts.
                async with Database.sessionmaker()() as db:
                    accounts = (await db.execute(
                        select(Persona.account_uid).where(Persona.uid.in_([p1, p2]))
                    )).scalars().all()
                self.assertEqual(accounts, [a, a])
                held = asyncio.Event()
                contender_started = asyncio.Event()
                permit_commit = asyncio.Event()
                last1, last2 = uuid4(), uuid4()

                async def holder():
                    async with Database.sessionmaker()() as db:
                        async with db.begin():
                            result = await reserve_media_bytes(db, accounts[0], last1, 1, ttl_seconds=300)
                            held.set()
                            await asyncio.wait_for(permit_commit.wait(), 10)
                            return result

                async def contender():
                    await asyncio.wait_for(held.wait(), 10)
                    async with Database.sessionmaker()() as db:
                        async with db.begin():
                            contender_started.set()
                            return await reserve_media_bytes(db, accounts[1], last2, 1, ttl_seconds=300)

                task1 = asyncio.create_task(holder())
                task2 = asyncio.create_task(contender())
                await asyncio.wait_for(contender_started.wait(), 10)
                # Give the contender a chance to enter its lock acquisition.
                # It cannot observe the holder's pending capacity as available.
                await asyncio.sleep(0.1)
                permit_commit.set()
                results = await asyncio.wait_for(asyncio.gather(task1, task2, return_exceptions=True), 10)
                self.assertEqual(results[0].status, "pending")
                self.assertIsInstance(results[1], QuotaExceeded)
                await quota(a, (3, 2, 1, 0))
                await quota(b, (3, 0, 0, 3))

                # Downgrade retains usage and outstanding admitted bytes.
                await txn(set_account_quota_override, a, 1)
                await quota(a, (1, 2, 1, 0))
                self.assertEqual((await commit(a, last1, 1)).status, "committed")
                await quota(a, (1, 3, 0, 0))
                with self.assertRaises(QuotaExceeded):
                    await reserve(a, last2, 1)
                await txn(set_account_quota_override, a, None)
                await quota(a, (3, 3, 0, 0))

                # Zero is an explicit override. Clearing it inherits global.
                await txn(set_account_quota_override, b, 0)
                with self.assertRaises(QuotaExceeded):
                    await reserve(b, request, 1)
                await txn(set_account_quota_override, b, None)
                await quota(b, (3, 0, 0, 3))

                # A rolled-back transaction returns no durable pending bytes.
                with self.assertRaisesRegex(RuntimeError, "rollback fixture"):
                    async with Database.sessionmaker()() as db:
                        async with db.begin():
                            await reserve_media_bytes(db, b, request, 1, ttl_seconds=300)
                            raise RuntimeError("rollback fixture")
                await quota(b, (3, 0, 0, 3))

                # Reusing the same request UID across Accounts is isolated.
                await reserve(b, request, 1)
                self.assertEqual((await txn(release_media_reservation, b, request)).status, "released")
                self.assertEqual((await txn(release_media_reservation, b, request)).status, "released")
                self.assertEqual((await reserve(b, request, 1)).status, "released")
                self.assertEqual((await commit(b, request, 1)).status, "released")
                await quota(b, (3, 0, 0, 3))

                await reserve(b, released, 1)
                await reserve(b, expired, 1)
                await reserve(b, expired_commit, 1)
                async with Database.sessionmaker()() as db:
                    async with db.begin():
                        now = (await db.execute(select(func.clock_timestamp()))).scalar_one()
                        for uid in (released, expired, expired_commit):
                            row = await db.get(MediaUploadReservation, (b, uid))
                            row.created_at = now - timedelta(seconds=2)
                            row.expires_at = now - timedelta(seconds=1)
                self.assertEqual((await commit(b, expired_commit, 1)).status, "expired")
                self.assertEqual(await txn(expire_media_reservations, b, limit=1), 1)
                await quota(b, (3, 0, 1, 2))
                self.assertEqual(await txn(expire_media_reservations, b), 1)
                self.assertEqual(await txn(expire_media_reservations, b), 0)
                self.assertEqual((await txn(release_media_reservation, b, released)).status, "expired")
                self.assertEqual((await reserve(b, expired, 1)).status, "expired")
                await quota(b, (3, 0, 0, 3))

                rollback_commit = uuid4()
                await reserve(b, rollback_commit, 1)
                with self.assertRaisesRegex(RuntimeError, "commit rollback fixture"):
                    async with Database.sessionmaker()() as db:
                        async with db.begin():
                            await commit_media_bytes(db, b, rollback_commit, verified_size_bytes=1)
                            raise RuntimeError("commit rollback fixture")
                await quota(b, (3, 0, 1, 2))
                self.assertEqual((await txn(release_media_reservation, b, rollback_commit)).status, "released")

                # Commit vs cancellation serializes to exactly one terminal state.
                race = uuid4()
                await reserve(b, race, 1)
                final1, final2 = await asyncio.wait_for(asyncio.gather(
                    commit(b, race, 1), txn(release_media_reservation, b, race),
                ), 10)
                self.assertEqual(final1.status, final2.status)
                self.assertIn(final1.status, {"committed", "released"})
                consumed = int(final1.status == "committed")
                await quota(b, (3, consumed, 0, 3 - consumed))

                await txn(set_default_quota, 0)
                await quota(a, (0, 3, 0, 0))
                await quota(b, (0, consumed, 0, 0))
            finally:
                async with Database.sessionmaker()() as db:
                    async with db.begin():
                        await set_default_quota(db, original)
                        await db.execute(delete(Account).where(Account.uid.in_([a, b])))
                await Database.dispose()

        asyncio.run(run())

    def test_own_http_status_is_read_only_scoped_and_current_session(self):
        import httpx

        from app import create_app
        from utils.jwt import create_access_token

        self.assertIn(config.DB_NAME, {"chat_ci", "pubchat_media_quota_test"})

        async def run():
            ensure_models_registered()
            a, b, p1, p2, p3 = (uuid4() for _ in range(5))
            sid_a, sid_a2, sid_b, expired_sid = (uuid4() for _ in range(4))
            sessions = Database.sessionmaker()
            now = datetime.utcnow()
            huge = 2**63 - 1
            accounts = [a, b]

            async def txn(fn, *args, **kwargs):
                async with sessions() as db:
                    async with db.begin():
                        return await fn(db, *args, **kwargs)

            def auth(account, sid=None):
                payload = {"user_uid": str(account)}
                if sid is not None:
                    payload["session_uid"] = str(sid)
                return {"Authorization": "Bearer " + create_access_token(payload)}

            async with sessions() as db:
                original = (await db.get(MediaQuotaPolicy, 1)).default_limit_bytes
                db.add_all([Account(uid=i) for i in accounts])
                await db.flush()
                db.add_all([
                    Persona(uid=p1, account_uid=a, handle="quota-" + p1.hex[:12], display_name="Quota One"),
                    Persona(uid=p2, account_uid=a, handle="quota-" + p2.hex[:12], display_name="Quota Two", is_primary=False),
                    Persona(uid=p3, account_uid=b, handle="quota-" + p3.hex[:12], display_name="Quota Other"),
                ])
                await db.flush()
                for sid, owner, persona, expiration in [
                    (sid_a, a, p1, now + timedelta(hours=1)), (sid_a2, a, p2, now + timedelta(hours=1)),
                    (sid_b, b, p3, now + timedelta(hours=1)), (expired_sid, a, p1, now - timedelta(seconds=1)),
                ]:
                    db.add(IdentitySession(uid=sid, account_uid=owner, active_persona_uid=persona,
                                           refresh_token_hash=uuid4().hex + uuid4().hex, expires_at=expiration))
                await db.commit()

            async def wait_on_db_lock():
                for _ in range(100):
                    async with sessions() as observer:
                        blocked = (await observer.execute(text(
                            "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'"
                        ))).scalar_one()
                    if blocked:
                        return
                    await asyncio.sleep(.02)
                self.fail("HTTP quota request did not reach actual database lock")

            try:
                await txn(set_default_quota, None)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url="http://test") as client:
                    path = "/media/v1/quota"
                    async def read(header, expected=200, url=path):
                        response = await client.get(url, headers=header)
                        self.assertEqual(response.status_code, expected, response.text)
                        if expected == 200:
                            self.assertEqual(response.headers.get("Cache-Control"), "no-store")
                            self.assertEqual(set(response.json()), {"status", "quota"})
                            self.assertEqual(response.json()["status"], "ok")
                            q = response.json()["quota"]
                            self.assertEqual(set(q), {"limit_bytes", "used_bytes", "reserved_bytes", "remaining_bytes"})
                            return q

                    await read({}, 401)
                    await read(auth(a), 401)
                    await read(auth(a, sid_b), 401)
                    await read(auth(a, expired_sid), 401)
                    self.assertEqual(await read(auth(a, sid_a)), {
                        "limit_bytes": None, "used_bytes": "0", "reserved_bytes": "0", "remaining_bytes": "0",
                    })
                    async with sessions() as db:
                        self.assertIsNone(await db.get(AccountMediaQuota, a))
                    await txn(set_account_quota_override, a, huge)
                    await txn(set_account_quota_override, b, 0)
                    committed, pending = uuid4(), uuid4()
                    await txn(reserve_media_bytes, a, committed, 9007199254740993, ttl_seconds=300)
                    await txn(commit_media_bytes, a, committed, verified_size_bytes=9007199254740993)
                    await txn(reserve_media_bytes, a, pending, 17, ttl_seconds=300)
                    expected = {
                        "limit_bytes": str(huge), "used_bytes": "9007199254740993",
                        "reserved_bytes": "17", "remaining_bytes": str(huge - 9007199254740993 - 17),
                    }
                    self.assertEqual(await read(auth(a, sid_a)), expected)
                    self.assertEqual(await read(auth(a, sid_a2)), expected)  # same owner, different Persona
                    self.assertEqual(await read(auth(a, sid_a), url=path+f"?account_uid={b}&persona_uid={p3}"), expected)
                    self.assertEqual(await read(auth(b, sid_b)), {
                        "limit_bytes": "0", "used_bytes": "0", "reserved_bytes": "0", "remaining_bytes": "0",
                    })
                    # Downward override preserves counted bytes, remaining clamps to 0.
                    await txn(set_account_quota_override, a, 1)
                    self.assertEqual(await read(auth(a, sid_a)), {**expected, "limit_bytes": "1", "remaining_bytes": "0"})

                    # No reconciliation or expiration writes are performed by GET.
                    async with sessions() as db:
                        async with db.begin():
                            row = await db.get(MediaUploadReservation, (a, pending))
                            clock = (await db.execute(select(func.clock_timestamp()))).scalar_one()
                            row.created_at = clock - timedelta(seconds=2)
                            row.expires_at = clock - timedelta(seconds=1)
                    self.assertEqual((await read(auth(a, sid_a)))["reserved_bytes"], "17")
                    async with sessions() as db:
                        self.assertEqual((await db.get(MediaUploadReservation, (a, pending))).status, "pending")

                    # Snapshot waits for ledger commit, rather than mixing old
                    # reserved with new used bytes in an HTTP response.
                    await txn(set_account_quota_override, a, huge)
                    await txn(release_media_reservation, a, pending)
                    fresh = uuid4()
                    await txn(reserve_media_bytes, a, fresh, 5, ttl_seconds=300)
                    async with sessions() as writer:
                        await commit_media_bytes(writer, a, fresh, verified_size_bytes=5)
                        waiting = asyncio.create_task(read(auth(a, sid_a)))
                        await wait_on_db_lock()
                        self.assertFalse(waiting.done())
                        await writer.commit()
                        result = await asyncio.wait_for(waiting, 5)
                        self.assertEqual((result["used_bytes"], result["reserved_bytes"]), ("9007199254740998", "0"))
                        self.assertEqual(result["remaining_bytes"], str(huge - 9007199254740998))

                    # Revoke while an authenticated quota GET is blocked by
                    # the policy writer. The post-lock session check must deny.
                    async with sessions() as writer:
                        await writer.execute(select(MediaQuotaPolicy).where(MediaQuotaPolicy.id==1).with_for_update())
                        waiting = asyncio.create_task(read(auth(a, sid_a), expected=401))
                        await wait_on_db_lock()
                        self.assertFalse(waiting.done())
                        async with sessions() as revoker:
                            row = await revoker.get(IdentitySession, sid_a)
                            row.revoked_at = datetime.utcnow()
                            await revoker.commit()
                        await writer.commit()
                        await asyncio.wait_for(waiting, 5)
                    await read(auth(a, sid_a), 401)
                    self.assertEqual((await read(auth(a, sid_a2)))["used_bytes"], "9007199254740998")
                    async with sessions() as db:
                        row = await db.get(Account, b)
                        row.status = "disabled"
                        await db.commit()
                    await read(auth(b, sid_b), 403)
            finally:
                async with sessions() as db:
                    async with db.begin():
                        await set_default_quota(db, original)
                        await db.execute(delete(Account).where(Account.uid.in_(accounts)))
                await Database.dispose()

        asyncio.run(run())
