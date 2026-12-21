import asyncio
import time
import unittest

from socket_manager.outbound import OutboundPump


class FakeWebSocket:
    def __init__(self, *, block=False):
        self.block = block
        self.release = asyncio.Event()
        self.sent = []

    async def send_json(self, message):
        if self.block:
            await self.release.wait()
        self.sent.append(message)


class OutboundPumpTests(unittest.TestCase):
    def test_fast_consumer_preserves_order(self):
        async def run_case():
            failures = []

            async def on_failure(reason):
                failures.append(reason)

            websocket = FakeWebSocket()
            pump = OutboundPump(
                websocket,
                queue_size=8,
                send_timeout=0.2,
                on_failure=on_failure,
            )
            pump.start()
            try:
                for sequence in range(5):
                    self.assertTrue(pump.enqueue({"sequence": sequence}))
                await asyncio.wait_for(pump.queue.join(), timeout=1)
                self.assertEqual(
                    [item["sequence"] for item in websocket.sent],
                    [0, 1, 2, 3, 4],
                )
                self.assertEqual(failures, [])
            finally:
                await pump.stop()

        asyncio.run(run_case())

    def test_queue_overflow_is_non_blocking_and_isolates_slow_consumer(self):
        async def run_case():
            failure = asyncio.Event()
            reasons = []

            async def on_failure(reason):
                reasons.append(reason)
                failure.set()

            websocket = FakeWebSocket(block=True)
            pump = OutboundPump(
                websocket,
                queue_size=2,
                send_timeout=2.0,
                on_failure=on_failure,
            )
            pump.start()
            try:
                self.assertTrue(pump.enqueue({"sequence": 0}))
                await asyncio.sleep(0)  # sender takes sequence 0 and becomes blocked
                self.assertTrue(pump.enqueue({"sequence": 1}))
                self.assertTrue(pump.enqueue({"sequence": 2}))

                started = time.monotonic()
                self.assertFalse(pump.enqueue({"sequence": 3}))
                elapsed = time.monotonic() - started

                # Fan-out must not wait for the slow socket's send timeout.
                self.assertLess(elapsed, 0.05)
                await asyncio.wait_for(failure.wait(), timeout=0.2)
                self.assertEqual(reasons, ["queue_full"])
            finally:
                websocket.release.set()
                await pump.stop()

        asyncio.run(run_case())

    def test_send_timeout_evicts_stalled_consumer(self):
        async def run_case():
            failure = asyncio.Event()
            reasons = []

            async def on_failure(reason):
                reasons.append(reason)
                failure.set()

            websocket = FakeWebSocket(block=True)
            pump = OutboundPump(
                websocket,
                queue_size=4,
                send_timeout=0.05,
                on_failure=on_failure,
            )
            pump.start()
            try:
                self.assertTrue(pump.enqueue({"sequence": 1}))
                await asyncio.wait_for(failure.wait(), timeout=0.3)
                self.assertEqual(reasons, ["send_timeout"])
            finally:
                websocket.release.set()
                await pump.stop()

        asyncio.run(run_case())


class ConfirmedOutboundTests(unittest.IsolatedAsyncioTestCase):
    async def test_confirmed_write_waits_for_transport_and_preserves_order(self):
        ws = FakeWebSocket(block=True)
        async def fail(reason):
            self.fail(reason)
        pump = OutboundPump(ws, queue_size=4, send_timeout=1, on_failure=fail)
        pump.start()
        try:
            self.assertTrue(pump.enqueue({"type": "fanout"}))
            ready = asyncio.create_task(pump.send_confirmed({"type": "realtime_ready"}))
            await asyncio.sleep(0)
            self.assertFalse(ready.done())
            ws.release.set()
            self.assertTrue(await ready)
            self.assertEqual(ws.sent, [{"type": "fanout"}, {"type": "realtime_ready"}])
        finally:
            await pump.stop()

    async def test_stop_resolves_inflight_and_queued_receipts(self):
        ws = FakeWebSocket(block=True)
        async def fail(reason):
            self.fail(reason)
        pump = OutboundPump(ws, queue_size=4, send_timeout=1, on_failure=fail)
        pump.start()
        first = asyncio.create_task(pump.send_confirmed({"n": 1}))
        await asyncio.sleep(0)
        second = asyncio.create_task(pump.send_confirmed({"n": 2}))
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        await pump.stop()
        self.assertEqual(await asyncio.gather(first, second), [False, False])
        await asyncio.wait_for(pump.queue.join(), 0.2)
        self.assertEqual(ws.sent, [])

    async def test_confirmed_timeout_isolates_other_socket(self):
        failure = asyncio.Event()
        async def fail(reason):
            failure.set()
        slow = OutboundPump(FakeWebSocket(block=True), queue_size=2, send_timeout=0.05, on_failure=fail)
        fast_ws = FakeWebSocket()
        fast = OutboundPump(fast_ws, queue_size=2, send_timeout=0.2, on_failure=fail)
        slow.start()
        fast.start()
        try:
            stalled = asyncio.create_task(slow.send_confirmed({"type": "realtime_ready"}))
            self.assertTrue(await fast.send_confirmed({"type": "message"}))
            self.assertFalse(await stalled)
            await asyncio.wait_for(failure.wait(), 0.2)
            self.assertEqual(fast_ws.sent, [{"type": "message"}])
        finally:
            await slow.stop()
            await fast.stop()

    async def test_cancelled_queued_receipt_is_not_sent(self):
        ws = FakeWebSocket(block=True)
        async def fail(reason):
            self.fail(reason)
        pump = OutboundPump(ws, queue_size=4, send_timeout=1, on_failure=fail)
        pump.start()
        try:
            self.assertTrue(pump.enqueue({"n": 1}))
            await asyncio.sleep(0)
            queued = asyncio.create_task(pump.send_confirmed({"n": 2}))
            await asyncio.sleep(0)
            queued.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await queued
            ws.release.set()
            await asyncio.wait_for(pump.queue.join(), 0.2)
            self.assertEqual(ws.sent, [{"n": 1}])
        finally:
            await pump.stop()

    async def test_full_queue_rejects_confirmed_write(self):
        ws = FakeWebSocket(block=True)
        reasons = []
        async def fail(reason):
            reasons.append(reason)
        pump = OutboundPump(ws, queue_size=1, send_timeout=1, on_failure=fail)
        pump.start()
        try:
            self.assertTrue(pump.enqueue({"n": 1}))
            self.assertFalse(await pump.send_confirmed({"n": 2}))
            await asyncio.sleep(0)
            self.assertEqual(reasons, ["queue_full"])
        finally:
            await pump.stop()


class ManagedProxyOutboundTests(unittest.IsolatedAsyncioTestCase):
    async def test_space_and_messenger_proxies_share_pump_with_fanout(self):
        from unittest.mock import patch
        from uuid import uuid4
        from fastapi import WebSocketDisconnect
        from socket_manager.manager import ConnectionManager
        from views.rooms import ws_typing
        from views.messenger import ws_routers

        for surface in ("space", "messenger"):
            with self.subTest(surface=surface):
                with patch("socket_manager.manager.realtime_service.register_callback"):
                    manager = ConnectionManager()
                raw = FakeWebSocket(block=True)
                if surface == "space":
                    proxy = ws_typing.TypingAwareWebSocket(raw, uuid4(), uuid4(), None)
                    module, attr = ws_typing, "room_manager"
                else:
                    proxy = ws_routers.EncryptionPolicyWebSocket(raw, uuid4())
                    module, attr = ws_routers, "private_manager"

                with patch.object(module, attr, manager):
                    await manager._start_outbound(proxy)
                    try:
                        self.assertTrue(manager._enqueue_json(proxy, {"type": "fanout"}))
                        pending = asyncio.create_task(proxy.send_json({"type": "realtime_ready"}))
                        await asyncio.sleep(0)
                        self.assertFalse(pending.done())
                        raw.release.set()
                        await asyncio.wait_for(pending, 1)
                        self.assertEqual(raw.sent, [{"type": "fanout"}, {"type": "realtime_ready"}])
                    finally:
                        raw.release.set()
                        await manager._stop_outbound(proxy)

                    with self.assertRaises(WebSocketDisconnect):
                        await proxy.send_json({"type": "late"})
                    await manager.send_to_specific_user(proxy, {"type": "late_fallback"})
                    self.assertEqual(len(raw.sent), 2)


class RevokedSocketIsolationTests(unittest.IsolatedAsyncioTestCase):
    async def test_control_preparation_blocks_only_matching_socket(self):
        from types import SimpleNamespace
        from unittest.mock import AsyncMock, patch
        from uuid import uuid4
        from fastapi import WebSocketDisconnect
        from socket_manager.manager import ConnectionManager

        for kind, code in (("room_control", 4001), ("session_control", 4401), ("account_control", 4003)):
            with self.subTest(kind=kind):
                with patch("socket_manager.manager.realtime_service.register_callback"):
                    manager = ConnectionManager()
                user, other, room, session = uuid4(), uuid4(), uuid4(), uuid4()
                blocked, healthy = FakeWebSocket(block=True), FakeWebSocket()
                blocked.close = AsyncMock()
                healthy.close = AsyncMock()
                blocked.state = SimpleNamespace(account_uid=user, session_uid=session)
                healthy.state = SimpleNamespace(account_uid=other, session_uid=uuid4())
                if kind == "room_control":
                    manager.room_connections[room] = [(blocked, user), (healthy, other)]
                    event = {"kind": kind, "action": "disconnect_user", "room_uid": str(room), "user_uid": str(user)}
                elif kind == "session_control":
                    manager.user_connections = {user: [blocked], other: [healthy]}
                    event = {"kind": kind, "action": "disconnect", "account_uid": str(user), "session_uid": str(session)}
                else:
                    manager.user_connections = {user: [blocked], other: [healthy]}
                    event = {"kind": kind, "action": "disconnect_account", "user_uid": str(user)}

                await manager._start_outbound(blocked)
                await manager._start_outbound(healthy)
                try:
                    pending = asyncio.create_task(manager.outbound_pumps[blocked].send_confirmed({"type": "pending"}))
                    await asyncio.sleep(0)
                    manager._prepare_bus_event(event)
                    self.assertFalse(manager._enqueue_json(blocked, {"type": "late"}))
                    self.assertFalse(await asyncio.wait_for(pending, 1))
                    with self.assertRaises(WebSocketDisconnect) as error:
                        await manager.touch_connection(blocked)
                    self.assertEqual(error.exception.code, code)
                    self.assertEqual(blocked.close.await_args.kwargs["code"], code)
                    with self.assertRaises(WebSocketDisconnect):
                        await manager.send_confirmed(blocked, {"type": "late"})
                    await manager.send_confirmed(healthy, {"type": "message"})
                    self.assertEqual(healthy.sent, [{"type": "message"}])
                    self.assertEqual(blocked.sent, [])
                    healthy.close.assert_not_awaited()
                finally:
                    await manager._stop_outbound(blocked)
                    await manager._stop_outbound(healthy)


if __name__ == "__main__":
    unittest.main()
