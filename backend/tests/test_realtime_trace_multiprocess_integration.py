"""Actual HTTP ticket on process A and WebSocket on process B over Redis/PG."""
import asyncio
import json
import os
import time
import unittest
from uuid import uuid4

import httpx
import websockets
from sqlalchemy import delete

from components.identity.model import Account
from components.model_registry import ensure_models_registered
from components.user.model import User
from database import Database
from utils.jwt import create_access_token
from utils.realtime_trace import PREFIX, valid_record
from tests.test_realtime_multiprocess_integration import _allocate_port, _spawn_uvicorn, _stop_process


@unittest.skipUnless(os.getenv("PUBCHAT_REALTIME_TRACE_INTEGRATION") == "1", "requires isolated PG/Redis")
class RealtimeTraceMultiprocessTests(unittest.TestCase):
    def test_cross_worker_http_ticket_to_safari_ready_heartbeat_close(self):
        async def run():
            ensure_models_registered()
            account_uid, user_uid = uuid4(), uuid4()
            ua = "Mozilla iPhone Version/18.0 Safari/605.1.15 PRIVATE_UA"
            async with Database.sessionmaker()() as db:
                db.add(User(uid=user_uid, username=f"fixture-{user_uid.hex[:20]}"))
                await db.flush()
                db.add(Account(uid=account_uid, legacy_user_uid=user_uid, status="active", trust_level="new"))
                await db.commit()
            servers, output, secrets = [], [], [str(account_uid), str(user_uid), "PRIVATE_UA"]
            try:
                env = {"PUBCHAT_RT_TRACE": "1", "PUBCHAT_RT_TRACE_UNTIL": str(int(time.time()) + 120)}
                a, b = _allocate_port(), _allocate_port()
                servers.append(_spawn_uvicorn(a, env))
                servers.append(_spawn_uvicorn(b, env))
                token = create_access_token({"user_uid": str(account_uid)})
                secrets.append(token)
                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{a}", headers={"User-Agent": ua}, trust_env=False) as client:
                    csrf = (await client.get("/csrf/get")).json()["csrf_token"]
                    secrets.append(csrf)
                    issued = await client.post("/realtime/v2/tickets", json={"target":"messenger"},
                        headers={"Authorization": "Bearer " + token, "X-CSRF-Token": csrf})
                    self.assertEqual(issued.status_code, 201)
                    ticket = issued.json()["ticket"]
                    secrets.append(ticket)
                async with websockets.connect(f"ws://127.0.0.1:{b}/ws/v2/messenger", user_agent_header=ua,
                                              ping_interval=None, open_timeout=5, close_timeout=2, proxy=None) as ws:
                    await ws.send(json.dumps({"type":"auth", "ticket":ticket}))
                    ready = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    self.assertEqual(ready["type"], "realtime_ready")
                    self.assertIs(ready["heartbeat_ack"], True)
                    secrets.append("PRIVATE_HEARTBEAT_EXTRA")
                    await ws.send(json.dumps({"type":"heartbeat", "heartbeat_id":17, "extra":"PRIVATE_HEARTBEAT_EXTRA"}))
                    self.assertEqual(json.loads(await asyncio.wait_for(ws.recv(), 5)),
                                     {"type":"heartbeat_ack", "heartbeat_id":17})
                    await asyncio.sleep(.2)
                    await ws.close(code=1000, reason="PRIVATE_CLOSE_REASON")
                    secrets.append("PRIVATE_CLOSE_REASON")
                # Also exercise a malformed auth frame: no ticket correlation,
                # terminal policy code only (no raw frame).
                async with websockets.connect(f"ws://127.0.0.1:{b}/ws/v2/messenger", user_agent_header=ua,
                                              ping_interval=None, open_timeout=5, close_timeout=2, proxy=None) as ws:
                    await ws.send(json.dumps({"type":"auth", "ticket":"bad"}))
                    await ws.wait_closed()
                    self.assertEqual(ws.close_code, 4401)
            finally:
                for server in servers:
                    output.append(await asyncio.to_thread(_stop_process, server))
                    if server.stdout is not None:
                        server.stdout.close()
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(Account).where(Account.uid == account_uid))
                    await db.execute(delete(User).where(User.uid == user_uid))
                    await db.commit()
                await Database.dispose()
            rows = [json.loads(line[len(PREFIX):]) for log in output for line in log.splitlines() if line.startswith(PREFIX)]
            self.assertTrue(rows)
            self.assertTrue(all(valid_record(row) for row in rows))
            data = json.dumps(rows)
            for secret in secrets:
                self.assertNotIn(secret, data)
            start = next(r for r in rows if r["event"]=="begin" and r["target"]=="ticket")
            link = next(r for r in rows if r["event"]=="link")
            self.assertEqual(link["ticket_attempt"], start["attempt"])
            self.assertNotEqual(link["pid"], start["pid"])
            self.assertEqual(start["client"], "iphone_safari")
            stages = [r["stage"] for r in rows if r["event"]=="phase" and r["attempt"]==link["attempt"]]
            self.assertEqual(stages, ["upgrade_accepted","auth_frame","ticket_validated","identity_validated",
                                      "ready","heartbeat_received","heartbeat_processed"])
            self.assertTrue(any(r["event"]=="end" and r["attempt"]==start["attempt"] and r["status"]==201 for r in rows))
            self.assertTrue(any(r["event"]=="end" and r["attempt"]==link["attempt"] and r["peer_code"]==1000 for r in rows))
            self.assertTrue(any(r["event"]=="end" and r["close_code"]==4401 for r in rows))
            self.assertTrue(any(r["event"]=="worker" and r["redis_listener"] for r in rows))
            print("REALTIME_TRACE_MULTIPROCESS_POSTGRES_REDIS_PASS", flush=True)
        asyncio.run(run())
