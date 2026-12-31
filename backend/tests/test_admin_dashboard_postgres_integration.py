"""Dashboard semantics against real isolated PostgreSQL and Redis."""
import asyncio
from datetime import datetime, timedelta
import json
import os
import sys
import unittest
from unittest.mock import patch
from uuid import uuid4

import httpx
from sqlalchemy import delete, event, extract, func, select

from app import app
from components.device.model import UserDevice
from components.identity.model import Account, AccountRole
from components.message.model import Message
from components.model_registry import ensure_models_registered
from components.realtime import realtime_service
from components.room.model import Room
from components.user.model import User
from database import Database
from socket_manager import call_manager, private_manager, room_manager
from utils.jwt import create_access_token


@unittest.skipUnless(os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1", "requires isolated PG/Redis")
class AdminDashboardPostgresIntegrationTests(unittest.TestCase):
    def test_scopes_and_uuid_ranking(self):
        async def run():
            ensure_models_registered()
            admin, ordinary, removed, remote, new_account = (uuid4() for _ in range(5))
            accounts = (admin, ordinary, removed, remote, new_account)
            active, disabled = uuid4(), uuid4()
            rooms = (active, disabled)
            marker = uuid4().hex[:12]
            now = datetime.utcnow()
            expired = now - timedelta(days=1)
            future = now + timedelta(days=1)
            connections = ("dashboard-" + marker + "-remote",)
            remote_process = None
            queries = []

            async with Database.sessionmaker()() as db:
                baseline_accounts = await db.scalar(select(func.count(Account.uid)).where(Account.deleted_at.is_(None)))
                baseline_new = await db.scalar(select(func.count(Account.uid)).where(Account.deleted_at.is_(None), Account.created_at >= now.replace(hour=0, minute=0, second=0, microsecond=0)))
                baseline_devices = await db.scalar(select(func.count(UserDevice.id)).join(User, User.uid == UserDevice.user_uid).where(UserDevice.is_active.is_(True), UserDevice.expires_at >= now, User.deleted_at.is_(None)))
                baseline_activity = await db.scalar(select(func.count(User.id)).where(User.deleted_at.is_(None), User.last_online >= now - timedelta(hours=24), extract("hour", User.last_online) == now.hour))
                db.add_all([User(uid=uid, username="dash_" + marker + str(n), gender=marker if uid != removed else marker + "-deleted",
                                 country=marker, city=marker, deleted_at=now if uid == removed else None,
                                 created_at=now, last_online=now) for n, uid in enumerate((admin, ordinary, removed, remote))])
                await db.flush()
                db.add_all([Account(uid=uid, status="active", deleted_at=now if uid == removed else None, created_at=now) for uid in accounts])
                db.add_all([Room(uid=active, name="Test active " + marker, owner_uid=admin, is_active=True),
                            Room(uid=disabled, name="Test inactive " + marker, owner_uid=admin, is_active=False)])
                await db.flush()
                db.add(AccountRole(account_uid=admin, role_id=3))
                db.add_all([Message(room_uid=uid, author_uid=ordinary, content_type="text", text="PRIVATE_" + marker, created_at=now) for uid in rooms])
                for index, (uid, expiry, enabled) in enumerate(((ordinary, future, True), (ordinary, expired, True),
                                                                 (removed, future, True), (ordinary, future, False))):
                    db.add(UserDevice(user_uid=uid, token="PRIVATE_" + marker + str(index), ip_address="192.0.2.1",
                                      user_agent="PRIVATE_" + marker, device_info={"browser": marker}, is_active=enabled, expires_at=expiry))
                await db.commit()
            try:
                await realtime_service.start()
                # A physically separate process registers one actual Redis presence.
                remote_process = await asyncio.create_subprocess_exec(
                    sys.executable, "-u", "-c", """
import asyncio
import sys
from components.realtime.service import RealtimeService
async def run():
    service = RealtimeService()
    await service.start()
    assert service.distributed
    try:
        await service.register_connection(sys.argv[1], sys.argv[2], "messenger")
        print("DASHBOARD_REMOTE_PRESENCE_READY", flush=True)
        await asyncio.to_thread(sys.stdin.readline)
    finally:
        await service.unregister_connection(sys.argv[1])
        await service.stop()
asyncio.run(run())
""", connections[0], str(remote),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.STDOUT,
                )
                async def wait_ready():
                    while True:
                        line = await remote_process.stdout.readline()
                        if not line:
                            self.fail("Independent presence process failed")
                        if b"DASHBOARD_REMOTE_PRESENCE_READY" in line:
                            return
                await asyncio.wait_for(wait_ready(), 15)
                self.assertIsNone(remote_process.returncode)
                self.assertTrue(await realtime_service.is_online(remote))
                # Local registries model independent sockets in this worker; no
                # provider or real WebSocket client is involved in this fixture.
                with patch.object(private_manager, "user_connections", {ordinary: [object(), object()]}), \
                     patch.object(call_manager, "user_connections", {ordinary: [object()], admin: [object()]}), \
                     patch.object(room_manager, "room_connections", {active: [(object(), ordinary), (object(), ordinary)], disabled: [(object(), admin)]}):
                    def record_sql(conn, cursor, statement, params, context, executemany):
                        queries.append(statement.lower())
                    engine = Database.get_engine()
                    event.listen(engine.sync_engine, "before_cursor_execute", record_sql)
                    try:
                        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
                            header = lambda uid: {"Authorization": "Bearer " + create_access_token({"user_uid": str(uid)})}
                            response = await client.get("/admin/dashboard/stats", headers=header(admin))
                            self.assertEqual(response.status_code, 200, response.text)
                            stats = response.json()["stats"]
                            self.assertEqual(stats["online_scope"], "current_process")
                            self.assertEqual(stats["online_users"], 2)  # remote index deliberately excluded
                            self.assertEqual(stats["popular_rooms_scope"], "current_process")
                            self.assertEqual([r["name"] for r in stats["popular_rooms"]], ["Test active " + marker])
                            self.assertEqual(stats["popular_rooms"][0]["active_users"], 1)
                            self.assertEqual(stats["popular_rooms"][0]["messages_last_week"], 1)
                            self.assertEqual(stats["total_accounts"], baseline_accounts + 4)
                            self.assertEqual(stats["new_accounts_today"], baseline_new + 4)
                            self.assertEqual(stats["devices_data"]["active_now"], baseline_devices + 1)
                            self.assertEqual(next(row["count"] for row in stats["activity_data"] if row["hour"] == now.hour), baseline_activity + 3)
                            self.assertEqual(next(row["count"] for row in stats["gender_data"] if row["gender"] == marker), 3)
                            self.assertNotIn(marker + "-deleted", json.dumps(stats))
                            self.assertEqual(next(row["count"] for row in stats["geo_data"] if row["country"] == marker), 3)
                            self.assertEqual(next(row["count"] for row in stats["devices_data"]["browsers"] if row["name"] == marker), 1)
                            self.assertNotIn("PRIVATE_" + marker, json.dumps(stats))
                            self.assertNotIn("192.0.2.1", json.dumps(stats))
                            self.assertEqual((await client.get("/admin/dashboard/stats", headers=header(ordinary))).status_code, 403)
                            self.assertEqual((await client.get("/admin/dashboard/stats")).status_code, 401)
                    finally:
                        event.remove(engine.sync_engine, "before_cursor_execute", record_sql)
                    device_queries = [q for q in queries if "from user_devices" in q]
                    self.assertEqual(len(device_queries), 1)
                    self.assertNotIn("user_devices.token", device_queries[0])
                    self.assertNotIn("user_devices.user_agent", device_queries[0])
                print("ADMIN_DASHBOARD_REAL_PG_REDIS_SCOPES_PASS", flush=True)
            finally:
                if remote_process is not None and remote_process.returncode is None:
                    remote_process.stdin.close()
                    try:
                        await asyncio.wait_for(remote_process.wait(), 10)
                    except asyncio.TimeoutError:
                        remote_process.kill()
                        await remote_process.wait()
                await realtime_service.unregister_connection(connections[0])
                await realtime_service.stop()
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(Message).where(Message.room_uid.in_(rooms)))
                    await db.execute(delete(Room).where(Room.uid.in_(rooms)))
                    await db.execute(delete(UserDevice).where(UserDevice.user_uid.in_(accounts)))
                    await db.execute(delete(AccountRole).where(AccountRole.account_uid.in_(accounts)))
                    await db.execute(delete(Account).where(Account.uid.in_(accounts)))
                    await db.execute(delete(User).where(User.uid.in_(accounts)))
                    await db.commit()
                await Database.dispose()
        asyncio.run(run())
