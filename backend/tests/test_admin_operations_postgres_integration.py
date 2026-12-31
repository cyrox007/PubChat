"""Existing admin telemetry API against isolated real PG/Redis, no provider I/O."""
import asyncio
from datetime import datetime, timedelta
import json
import os
import unittest
from uuid import uuid4

import httpx
from sqlalchemy import delete

from app import app
from components.identity.model import Account, AccountRole
from components.model_registry import ensure_models_registered
from components.notification.model import ExternalDeliveryLedger
from components.realtime import realtime_service
from database import Database
from utils.jwt import create_access_token


@unittest.skipUnless(os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1", "requires isolated PG/Redis")
class AdminOperationsPostgresIntegrationTests(unittest.TestCase):
    def test_scoped_nested_contract_admin_only_and_redacted(self):
        async def run():
            ensure_models_registered()
            admin, moderator, ordinary = (uuid4() for _ in range(3))
            accounts = (admin, moderator, ordinary)
            now = datetime.utcnow()
            marker = "synthetic-private-aggregate-" + uuid4().hex
            endpoints = ("http", "postgres-pool", "realtime-redis", "external-delivery")
            headers = {uid: {"Authorization": "Bearer " + create_access_token({"user_uid": str(uid)})} for uid in accounts}
            async with Database.sessionmaker()() as db:
                db.add_all([Account(uid=uid, status="active", trust_level="new") for uid in accounts])
                await db.flush()
                db.add_all([AccountRole(account_uid=admin, role_id=3), AccountRole(account_uid=moderator, role_id=2)])
                await db.commit()
            try:
                await realtime_service.start()
                self.assertTrue(realtime_service.distributed)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
                    base = "/admin/operations/"
                    initial = (await client.get(base + "external-delivery", headers=headers[admin])).json()["metrics"]
                    async with Database.sessionmaker()() as db:
                        db.add_all([
                            ExternalDeliveryLedger(account_uid=ordinary, channel="email", status="pending", aggregate_key=marker,
                                dedupe_key=uuid4().hex, next_attempt_at=now - timedelta(hours=2), created_at=now - timedelta(hours=2), updated_at=now),
                            ExternalDeliveryLedger(account_uid=ordinary, channel="web_push", status="delivered", aggregate_key=marker,
                                dedupe_key=uuid4().hex, delivered_at=now, attempt_count=1, created_at=now, updated_at=now),
                            ExternalDeliveryLedger(account_uid=ordinary, channel="native_push", status="processing", aggregate_key=marker,
                                dedupe_key=uuid4().hex, claim_token=marker, claim_expires_at=now - timedelta(minutes=5), created_at=now, updated_at=now),
                        ])
                        await db.commit()
                    metrics = {}
                    for endpoint in endpoints:
                        response = await client.get(base + endpoint, headers=headers[admin])
                        self.assertEqual(response.status_code, 200)
                        metrics[endpoint] = response.json()["metrics"]
                        for uid in (moderator, ordinary):
                            denied = await client.get(base + endpoint, headers=headers[uid])
                            self.assertEqual(denied.status_code, 403)
                            self.assertNotIn("metrics", denied.json())
                        self.assertEqual((await client.get(base + endpoint)).status_code, 401)

                    http = metrics["http"]
                    self.assertEqual(http["scope"], "current_process")
                    self.assertFalse(http["aggregation"]["cross_process"])
                    self.assertIn("error_5xx_percent", http["sample"])
                    pg = metrics["postgres-pool"]
                    self.assertEqual(pg["pool"]["scope"], "current_process")
                    self.assertFalse(pg["aggregation"]["cross_process"])
                    self.assertIn("checked_out_connections", pg["pool"])
                    self.assertGreaterEqual(pg["pool"]["max_connections"], pg["pool"]["checked_out_connections"])
                    self.assertGreaterEqual(pg["pool"]["utilization_percent"], 0)
                    self.assertLessEqual(pg["pool"]["utilization_percent"], 100)
                    redis = metrics["realtime-redis"]
                    self.assertTrue(redis["pool"]["connected"])
                    self.assertIn("in_use_connections", redis["pool"])
                    self.assertIn("utilization_percent", redis["pool"])
                    delivery = metrics["external-delivery"]
                    self.assertEqual(delivery["window_hours"], 24)
                    for channel, field in (("email", "pending_count"), ("web_push", "delivered_count"), ("native_push", "expired_claim_count")):
                        self.assertEqual(delivery["channels"][channel][field], initial["channels"][channel][field] + 1)
                    self.assertIn("native_push.expired_processing_claims", delivery["attention_reasons"])
                    serialized = json.dumps(metrics)
                    for forbidden in (marker, "postgresql://", "redis://", *(str(uid) for uid in accounts)):
                        self.assertNotIn(forbidden, serialized)
                    self.assertTrue(all(not exposed for value in metrics.values() for exposed in value["privacy"].values()))
                    print("ADMIN_OPERATIONS_REAL_PG_REDIS_API_PASS", flush=True)
            finally:
                await realtime_service.stop()
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(ExternalDeliveryLedger).where(ExternalDeliveryLedger.account_uid.in_(accounts)))
                    await db.execute(delete(Account).where(Account.uid.in_(accounts)))
                    await db.commit()
                await Database.dispose()
        asyncio.run(run())
