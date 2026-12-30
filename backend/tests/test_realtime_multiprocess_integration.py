import asyncio
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import unittest
from uuid import UUID, uuid4

import redis.asyncio as redis
import websockets
from websockets.exceptions import ConnectionClosed

from sqlalchemy import delete, func, select, text

from components.identity.model import Account
from components.message.model import Message
from components.model_registry import ensure_models_registered
from components.realtime.service import RealtimeService
from components.room.model import Room
from components.space.model import SpaceMembership
from components.user.model import User
from database import Database
from settings import config


BACKEND_DIR = Path(__file__).resolve().parents[1]


def _allocate_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _spawn_uvicorn(port: int, overrides: dict[str, str] | None = None) -> subprocess.Popen:
    env = os.environ.copy()
    env["DEBUG"] = "False"
    env["REDIS_URL"] = config.REDIS_URL
    env["PYTHONUNBUFFERED"] = "1"
    env.update(overrides or {})

    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "uvicorn",
            "app:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--workers",
            "1",
            "--timeout-graceful-shutdown",
            "3",
            "--log-level",
            "warning",
        ],
        cwd=BACKEND_DIR,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    _wait_for_server(process, port)
    return process


def _wait_for_server(process: subprocess.Popen, port: int, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            output = process.stdout.read() if process.stdout else ""
            raise AssertionError(
                f"Uvicorn process exited before becoming ready on port {port}:\n{output}"
            )
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.25):
                return
        except OSError:
            time.sleep(0.1)

    _stop_process(process)
    raise AssertionError(f"Uvicorn process did not become ready on port {port}")


def _stop_process(process: subprocess.Popen | None) -> str:
    if process is None:
        return ""
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
    return process.stdout.read() if process.stdout else ""


@unittest.skipUnless(
    os.getenv("PUBCHAT_REALTIME_MULTIPROCESS_INTEGRATION") == "1",
    "Realtime multi-process integration environment is not enabled",
)
class RealtimeMultiprocessIntegrationTests(unittest.TestCase):
    def test_real_uvicorn_workers_and_rolling_restart(self):
        async def run_case():
            original_debug = config.DEBUG
            service = RealtimeService()
            admin = redis.from_url(config.REDIS_URL, decode_responses=True)
            server_a = None
            server_b = None
            socket_a = None
            socket_b = None

            account_a = UUID("00000000-0000-0000-0000-000000000611")
            account_b = UUID("00000000-0000-0000-0000-000000000612")
            port_a = _allocate_port()
            port_b = _allocate_port()

            async def connect(port: int, account_uid: UUID):
                ticket, _ = await service.issue_ticket(account_uid, "messenger")
                websocket = await websockets.connect(
                    f"ws://127.0.0.1:{port}/ws/v2/messenger",
                    ping_interval=None,
                    open_timeout=5,
                    close_timeout=2,
                )
                await websocket.send(json.dumps({"type": "auth", "ticket": ticket}))
                ready = json.loads(await asyncio.wait_for(websocket.recv(), timeout=5))
                self.assertEqual(ready["type"], "realtime_ready")
                self.assertEqual(ready["protocol"], 2)
                self.assertEqual(ready["target"], "messenger")
                return websocket

            async def receive_type(websocket, expected_type: str, timeout: float = 5.0):
                deadline = asyncio.get_running_loop().time() + timeout
                while True:
                    remaining = deadline - asyncio.get_running_loop().time()
                    if remaining <= 0:
                        self.fail(f"Did not receive realtime frame type {expected_type!r}")
                    frame = json.loads(await asyncio.wait_for(websocket.recv(), timeout=remaining))
                    if frame.get("type") == expected_type:
                        return frame

            async def wait_online(account_uid: UUID, timeout: float = 5.0):
                deadline = asyncio.get_running_loop().time() + timeout
                while asyncio.get_running_loop().time() < deadline:
                    if await service.is_online(account_uid):
                        return
                    await asyncio.sleep(0.1)
                self.fail(f"Distributed presence did not become visible for {account_uid}")

            try:
                config.DEBUG = False
                await admin.flushdb()
                await service.start()
                self.assertTrue(service.distributed)

                server_a = _spawn_uvicorn(port_a)
                server_b = _spawn_uvicorn(port_b)

                # Each socket is owned by a different OS process. One-time tickets
                # are issued in this test process and consumed by those workers.
                socket_a = await connect(port_a, account_a)
                socket_b = await connect(port_b, account_b)
                await wait_online(account_a)
                await wait_online(account_b)

                # A third process publishes through Redis. Each worker must fan the
                # event out only to its process-local WebSocket object.
                await service.publish_user(
                    account_a,
                    {"type": "multiprocess_probe", "worker": "a", "sequence": 1},
                )
                frame_a = await receive_type(socket_a, "multiprocess_probe")
                self.assertEqual(frame_a["worker"], "a")
                self.assertEqual(frame_a["sequence"], 1)

                await service.publish_user(
                    account_b,
                    {"type": "multiprocess_probe", "worker": "b", "sequence": 1},
                )
                frame_b = await receive_type(socket_b, "multiprocess_probe")
                self.assertEqual(frame_b["worker"], "b")
                self.assertEqual(frame_b["sequence"], 1)

                # Simulate one node in a rolling restart. The other node must keep
                # serving traffic while the client reconnects with a fresh ticket.
                await asyncio.to_thread(_stop_process, server_a)
                server_a = None
                with self.assertRaises(ConnectionClosed):
                    while True:
                        await asyncio.wait_for(socket_a.recv(), timeout=5)
                socket_a = None

                await service.publish_user(
                    account_b,
                    {"type": "rolling_restart_probe", "sequence": 2},
                )
                frame_b = await receive_type(socket_b, "rolling_restart_probe")
                self.assertEqual(frame_b["sequence"], 2)

                server_a = _spawn_uvicorn(port_a)
                socket_a = await connect(port_a, account_a)
                await wait_online(account_a)

                await service.publish_user(
                    account_a,
                    {"type": "rolling_restart_probe", "sequence": 3},
                )
                frame_a = await receive_type(socket_a, "rolling_restart_probe")
                self.assertEqual(frame_a["sequence"], 3)
            finally:
                if socket_a is not None:
                    await socket_a.close()
                if socket_b is not None:
                    await socket_b.close()
                await asyncio.to_thread(_stop_process, server_a)
                await asyncio.to_thread(_stop_process, server_b)
                config.DEBUG = original_debug
                await service.stop()
                try:
                    await admin.flushdb()
                finally:
                    await admin.aclose()

        asyncio.run(run_case())


    def test_stalled_initialization_does_not_break_other_clients(self):
        async def run_case():
            ensure_models_registered()
            original_debug = config.DEBUG
            service = RealtimeService()
            admin = redis.from_url(config.REDIS_URL, decode_responses=True)
            users = [uuid4() for _ in range(3)]
            writer, peer, stalled = users
            room_uid = uuid4()
            servers, sockets = [], []
            port_a, port_b = _allocate_port(), _allocate_port()

            async def open_socket(port, user, target="room"):
                resource = room_uid if target == "room" else None
                ticket, _ = await service.issue_ticket(user, target, resource)
                path = f"rooms/{room_uid}" if target == "room" else "messenger"
                ws = await websockets.connect(
                    f"ws://127.0.0.1:{port}/ws/v2/{path}",
                    ping_interval=None, open_timeout=5, close_timeout=2,
                )
                sockets.append(ws)
                await ws.send(json.dumps({"type": "auth", "ticket": ticket}))
                return ws

            async def until_frame(ws, predicate, timeout=5):
                async def receive():
                    while True:
                        frame = json.loads(await ws.recv())
                        if predicate(frame):
                            return frame
                return await asyncio.wait_for(receive(), timeout)

            async def ready(ws, target="room"):
                initial = []
                def match(frame):
                    if frame.get("type") == "initial_data":
                        initial.extend(frame["messages"])
                    return frame.get("type") == "realtime_ready"
                frame = await until_frame(ws, match)
                self.assertEqual(frame["target"], target)
                self.assertEqual(frame["protocol"], 2)
                return initial

            async def message(ws, front_id):
                return await until_frame(ws, lambda f: f.get("type") == "message" and f.get("frontId") == front_id)

            async def exchange(sender, recipient, front_id, reply_to=None):
                payload = {"type": "message", "content_type": "text", "content": "Regression message", "frontId": front_id}
                if reply_to:
                    payload["reply_to_uid"] = reply_to
                await sender.send(json.dumps(payload))
                ack, remote = await asyncio.gather(message(sender, front_id), message(recipient, front_id))
                self.assertEqual(ack["uid"], remote["uid"])
                if reply_to:
                    self.assertEqual(remote["reply_to"]["uid"], reply_to)
                return remote["uid"], payload

            async def wait_until(probe, description, timeout=5):
                async def poll():
                    while True:
                        result = await probe()
                        if result:
                            return result
                        await asyncio.sleep(0.05)
                try:
                    return await asyncio.wait_for(poll(), timeout)
                except asyncio.TimeoutError:
                    self.fail(description)

            async def blocked_pids(holder):
                async with Database.sessionmaker()() as db:
                    return (await db.execute(text(
                        "SELECT pid FROM pg_stat_activity WHERE :holder = ANY(pg_blocking_pids(pid))"
                    ), {"holder": holder})).scalars().all()

            async def released(pids):
                async with Database.sessionmaker()() as db:
                    for pid in pids:
                        state = (await db.execute(text(
                            "SELECT state FROM pg_stat_activity WHERE pid = :pid"
                        ), {"pid": pid})).scalar_one_or_none()
                        if state not in (None, "idle"):
                            return False
                return True

            try:
                config.DEBUG = False
                await admin.flushdb()
                await service.start()
                self.assertTrue(service.distributed)
                async with Database.sessionmaker()() as db:
                    db.add_all([User(uid=uid, username=f"ws10-{uid.hex}") for uid in users])
                    await db.flush()
                    db.add_all([Account(uid=uid, legacy_user_uid=uid) for uid in users])
                    db.add(Room(uid=room_uid, name="WS-10 regression", owner_uid=writer, is_active=True))
                    await db.flush()
                    db.add_all([SpaceMembership(room_uid=room_uid, account_uid=uid) for uid in users])
                    await db.commit()

                for port in (port_a, port_b):
                    servers.append(_spawn_uvicorn(port, overrides={
                        "REALTIME_INIT_TIMEOUT_SECONDS": "15", "DB_POOL_SIZE": "4",
                        "DB_POOL_MAX_OVERFLOW": "0",
                    }))
                a = await open_socket(port_a, writer)
                b = await open_socket(port_b, peer)
                dm = await open_socket(port_a, writer, "messenger")
                await ready(a)
                await ready(b)
                await ready(dm, "messenger")

                for target in ("room", "messenger"):
                    with self.subTest(target=target):
                        async with Database.sessionmaker()() as lock:
                            holder = (await lock.execute(text("SELECT pg_backend_pid()"))).scalar_one()
                            await lock.execute(select(User.uid).where(User.uid == stalled).with_for_update())
                            broken = await open_socket(port_a, stalled, target)
                            pids = await wait_until(lambda: blocked_pids(holder), "initializer did not block on PostgreSQL row lock")
                            self.assertTrue(await service.is_online(stalled))

                            first_uid, _ = await exchange(a, b, str(uuid4()))
                            reply_id = str(uuid4())
                            reply_uid, payload = await exchange(b, a, reply_id, first_uid)
                            probe_id = str(uuid4())
                            await service.publish_user(writer, {"type": "ws10_probe", "id": probe_id})
                            await until_frame(dm, lambda f: f.get("id") == probe_id)

                            async def wait_for_failed_socket():
                                try:
                                    while True:
                                        frame = json.loads(await broken.recv())
                                        self.assertNotEqual(frame.get("type"), "realtime_ready")
                                except ConnectionClosed as exc:
                                    self.assertIsNotNone(exc.rcvd)
                                    self.assertEqual(exc.rcvd.code, 1013)
                            await asyncio.wait_for(wait_for_failed_socket(), 20)
                            async def offline():
                                return not await service.is_online(stalled)
                            await wait_until(offline, "stalled presence survived initialization timeout")
                            await wait_until(lambda: released(pids), "blocked PostgreSQL backend did not become idle")
                            self.assertFalse(await blocked_pids(holder))
                            await lock.rollback()

                        recovered = await open_socket(port_a, stalled, target)
                        history = await ready(recovered, target)
                        self.assertTrue(await service.is_online(stalled))
                        if target == "room":
                            self.assertIn(reply_uid, [item["uid"] for item in history])
                        await recovered.close()
                        await wait_until(offline, "recovered connection did not unregister")

                        # Reconnect the reply author and replay the same frontId.
                        await b.close()
                        b = await open_socket(port_b, peer)
                        await ready(b)
                        await b.send(json.dumps(payload))
                        self.assertEqual((await message(b, reply_id))["uid"], reply_uid)
                        async with Database.sessionmaker()() as db:
                            count = (await db.execute(select(func.count(Message.uid)).where(
                                Message.room_uid == room_uid, Message.author_uid == peer,
                                Message.front_id == reply_id,
                            ))).scalar_one()
                            self.assertEqual(count, 1)
                        # A fresh frame must still reach both healthy clients.
                        await exchange(a, b, str(uuid4()))
            finally:
                await asyncio.gather(*(ws.close() for ws in sockets), return_exceptions=True)
                for process in servers:
                    await asyncio.to_thread(_stop_process, process)
                try:
                    async with Database.sessionmaker()() as db:
                        await db.execute(delete(Message).where(Message.room_uid == room_uid))
                        await db.execute(delete(Room).where(Room.uid == room_uid))
                        await db.execute(delete(Account).where(Account.uid.in_(users)))
                        await db.execute(delete(User).where(User.uid.in_(users)))
                        await db.commit()
                finally:
                    config.DEBUG = original_debug
                    await Database.dispose()
                    await service.stop()
                    try:
                        await admin.flushdb()
                    finally:
                        await admin.aclose()

        asyncio.run(run_case())



if __name__ == "__main__":
    unittest.main()
