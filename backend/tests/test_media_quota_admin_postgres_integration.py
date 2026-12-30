import asyncio
import os
import unittest
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import delete, select

from components.identity.model import Account, AccountRole, PlatformRole
from components.media.quota_admin import read_admin_quota, update_admin_quota
from components.media.quota_model import MediaQuotaAudit, MediaQuotaPolicy
from components.media.quota_service import reserve_media_bytes, commit_media_bytes, set_default_quota
from components.model_registry import ensure_models_registered
from database import Database
from settings import config


@unittest.skipUnless(os.getenv("PUBCHAT_MEDIA_QUOTA_POSTGRES") == "1", "Needs isolated migrated PostgreSQL")
class MediaQuotaAdminPostgresTests(unittest.TestCase):
    def test_revision_account_isolation_atomic_audit_and_revocation(self):
        self.assertIn(config.DB_NAME, {"chat_ci", "pubchat_media_quota_test"})

        async def run():
            ensure_models_registered()
            a, b, target, stranger = (uuid4() for _ in range(4))
            ids = [a, b, target, stranger]
            sessions = Database.sessionmaker()

            async def txn(fn, *args, **kwargs):
                async with sessions() as db:
                    async with db.begin():
                        return await fn(db, *args, **kwargs)

            async def patch(actor, target_uid, value, previous):
                return await txn(update_admin_quota, actor, target_uid, value,
                                 previous["revision"], previous["default_revision"])

            async def reject(call, status):
                with self.assertRaises(HTTPException) as caught:
                    await call
                self.assertEqual(caught.exception.status_code, status)

            async with sessions() as db:
                original = (await db.get(MediaQuotaPolicy, 1)).default_limit_bytes
                db.add_all([Account(uid=i) for i in ids])
                await db.flush()
                admin = (await db.execute(select(PlatformRole.id).where(PlatformRole.name == "admin"))).scalar_one()
                mod = (await db.execute(select(PlatformRole.id).where(PlatformRole.name == "moderator"))).scalar_one()
                db.add_all([AccountRole(account_uid=a, role_id=admin), AccountRole(account_uid=b, role_id=admin),
                            AccountRole(account_uid=stranger, role_id=mod)])
                await db.commit()
            try:
                first = await txn(read_admin_quota, a)
                second = await txn(read_admin_quota, b)
                self.assertEqual(first, second)
                # Reciprocal admin reads use a consistent Account lock order.
                reciprocal = await asyncio.wait_for(asyncio.gather(
                    txn(read_admin_quota, a, b), txn(read_admin_quota, b, a)), timeout=5)
                self.assertEqual([x["target_account_uid"] for x in reciprocal], [str(b), str(a)])
                await reject(txn(read_admin_quota, stranger), 403)
                await reject(patch(stranger, None, 2, first), 403)
                results = await asyncio.gather(patch(a, None, 21, first), patch(b, None, 22, second), return_exceptions=True)
                winners = [x for x in results if isinstance(x, dict)]
                self.assertEqual(len(winners), 1)
                failures = [x for x in results if isinstance(x, HTTPException)]
                self.assertEqual([x.status_code for x in failures], [409])
                winner = winners[0]
                self.assertEqual(winner["audit"][0]["old_limit_bytes"], first["configured_limit_bytes"])
                self.assertEqual(len(winner["audit"]), len(first["audit"]) + 1)
                inherited = await txn(read_admin_quota, a, target)
                self.assertIsNone(inherited["configured_limit_bytes"])
                self.assertEqual(inherited["effective_limit_bytes"], winner["configured_limit_bytes"])

                # Global change invalidates every stale Account inheritance view.
                zero = await patch(a, None, 0, winner)
                self.assertNotEqual(zero["revision"], winner["revision"])
                await reject(patch(b, target, 8, inherited), 409)
                current = await txn(read_admin_quota, b, target)
                huge = 2**63 - 1
                override = await patch(b, target, huge, current)
                self.assertEqual(override["effective_limit_bytes"], str(huge))
                self.assertEqual(override["audit"][0]["actor_account_uid"], str(b))
                self.assertEqual(override["audit"][0]["old_limit_bytes"], None)
                self.assertEqual((await txn(read_admin_quota, a, stranger))["effective_limit_bytes"], "0")
                self.assertEqual(await patch(b, target, huge, override), override)

                # Changing policy never rewrites admitted bytes or cancels pending.
                request, pending = uuid4(), uuid4()
                await txn(reserve_media_bytes, target, request, 5, ttl_seconds=300)
                await txn(commit_media_bytes, target, request, verified_size_bytes=5)
                await txn(reserve_media_bytes, target, pending, 3, ttl_seconds=300)
                before = await txn(read_admin_quota, b, target)
                after = await patch(b, target, 1, before)
                self.assertEqual((after["used_bytes"], after["reserved_bytes"], after["remaining_bytes"]), ("5", "3", "0"))
                await txn(commit_media_bytes, target, pending, verified_size_bytes=3)
                after_commit = await txn(read_admin_quota, b, target)
                self.assertEqual((after_commit["used_bytes"], after_commit["reserved_bytes"]), ("8", "0"))

                # Rolled-back quota and audit remain invisible.
                async with sessions() as db:
                    temp = await update_admin_quota(db, b, target, None, after_commit["revision"], after_commit["default_revision"])
                    self.assertIsNone(temp["configured_limit_bytes"])
                    await db.rollback()
                self.assertEqual(await txn(read_admin_quota, b, target), after_commit)

                # ABA limit comes back, but old generation is still stale.
                restored = await patch(b, target, huge, after_commit)
                self.assertEqual(restored["effective_limit_bytes"], str(huge))
                self.assertNotEqual(restored["revision"], override["revision"])
                await reject(patch(b, target, 2, override), 409)
                # Revoke while request is blocked on policy lock: recheck
                # inside write transaction rejects before any quota/audit.
                async with sessions() as blocker:
                    await blocker.execute(select(MediaQuotaPolicy).where(MediaQuotaPolicy.id == 1).with_for_update())
                    waiting = asyncio.create_task(patch(b, target, 2, restored))
                    await asyncio.sleep(.05)
                    self.assertFalse(waiting.done())
                    async with sessions() as revoker:
                        await revoker.execute(delete(AccountRole).where(AccountRole.account_uid == b))
                        await revoker.commit()
                    await blocker.commit()
                    await reject(waiting, 403)
                self.assertEqual(await txn(read_admin_quota, a, target), restored)
                await reject(txn(read_admin_quota, b, target), 403)
            finally:
                # Isolated fixture; remove only test actor audit and test Accounts.
                async with sessions() as db:
                    await db.execute(delete(MediaQuotaAudit).where(MediaQuotaAudit.actor_account_uid.in_([a, b])))
                    await db.execute(delete(Account).where(Account.uid.in_(ids)))
                    await set_default_quota(db, original)
                    await db.commit()
                await Database.get_engine().dispose()

        asyncio.run(run())
