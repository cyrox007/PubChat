import asyncio
import json
import os
import subprocess
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

import redis.asyncio as redis

from components.realtime.service import RealtimeService, RealtimeUnavailable
from settings import config


@unittest.skipUnless(
    os.getenv("PUBCHAT_REDIS_RECOVERY_INTEGRATION") == "1",
    "Redis recovery integration environment is not enabled",
)
class RedisRecoveryIntegrationTests(unittest.TestCase):
    def test_service_recovers_after_redis_container_restart(self):
        container_id = os.environ.get("PUBCHAT_REDIS_CONTAINER_ID", "").strip()
        self.assertTrue(container_id, "PUBCHAT_REDIS_CONTAINER_ID is required")

        async def wait_for_redis(timeout: float = 15.0) -> None:
            deadline = time.monotonic() + timeout
            client = redis.from_url(config.REDIS_URL, decode_responses=True)
            try:
                while time.monotonic() < deadline:
                    try:
                        if await client.ping():
                            return
                    except Exception:
                        pass
                    await asyncio.sleep(0.25)
            finally:
                await client.aclose()
            raise AssertionError("Redis did not become ready after restart")

        async def run_case():
            original_debug = config.DEBUG
            service_a = RealtimeService()
            service_b = RealtimeService()
            account_uid = UUID("00000000-0000-0000-0000-000000000301")
            stopped = False

            try:
                config.DEBUG = False
                await service_a.start()
                await service_b.start()
                self.assertTrue(service_a.distributed)
                self.assertTrue(service_b.distributed)

                baseline_ticket, _ = await service_a.issue_ticket(account_uid, "messenger")
                self.assertIsNotNone(await service_b.consume_ticket(baseline_ticket, "messenger"))

                subprocess.run(
                    ["docker", "stop", "--time", "1", container_id],
                    check=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                stopped = True

                # Production semantics: outage must be visible. The service must
                # never silently dispatch locally when Redis is unavailable.
                with self.assertRaises(RealtimeUnavailable):
                    await service_a.publish({"kind": "recovery-outage-probe"})

                subprocess.run(
                    ["docker", "start", container_id],
                    check=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                stopped = False
                await wait_for_redis()

                # Same service objects must recover through redis-py connection
                # pools; no Python process/service reconstruction is allowed.
                recovered_ticket, _ = await service_a.issue_ticket(account_uid, "messenger")
                self.assertIsNotNone(await service_b.consume_ticket(recovered_ticket, "messenger"))

                received = asyncio.Event()
                payloads = []

                async def on_event(event):
                    if event.get("kind") == "recovery-after-restart":
                        payloads.append(event)
                        received.set()

                service_b.register_callback(on_event)

                # Listener reconnection is asynchronous after server restart. A
                # small retry window validates automatic resubscription without
                # restarting the RealtimeService object.
                deadline = time.monotonic() + 12
                while time.monotonic() < deadline and not received.is_set():
                    try:
                        await service_a.publish(
                            {"kind": "recovery-after-restart", "payload": {"ok": True}}
                        )
                    except RealtimeUnavailable:
                        pass
                    try:
                        await asyncio.wait_for(received.wait(), timeout=0.75)
                    except asyncio.TimeoutError:
                        await asyncio.sleep(0.25)

                self.assertTrue(received.is_set(), "Pub/Sub listener did not recover after Redis restart")
                self.assertEqual(payloads[-1]["payload"], {"ok": True})
                self.assertEqual(payloads[-1]["protocol"], 2)
            finally:
                if stopped:
                    subprocess.run(
                        ["docker", "start", container_id],
                        check=False,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                    await wait_for_redis()
                config.DEBUG = original_debug
                await service_a.stop()
                await service_b.stop()

        asyncio.run(run_case())


class RedisDispatchIsolationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.service = RealtimeService()

    async def asyncTearDown(self):
        await self.service.stop()

    async def drain(self):
        await asyncio.wait_for(
            asyncio.gather(*(q.join() for q in self.service._dispatch_queues.values())), 2
        )

    async def test_control_does_not_block_data_and_prepare_is_immediate(self):
        entered, release, data = asyncio.Event(), asyncio.Event(), asyncio.Event()
        prepared = []

        async def handler(event):
            if event["kind"] == "account_control":
                entered.set()
                await release.wait()
            else:
                data.set()

        self.service.register_callback(handler, prepare=lambda e: prepared.append(e["kind"]))
        await self.service._enqueue_dispatch({"kind": "account_control", "user_uid": "a"})
        self.assertEqual(prepared, ["account_control"])
        await asyncio.wait_for(entered.wait(), 1)
        await self.service._enqueue_dispatch({"kind": "user", "user_uid": "b"})
        await asyncio.wait_for(data.wait(), 1)
        self.assertFalse(release.is_set())
        release.set()
        await self.drain()

    async def test_slow_callback_and_scope_do_not_block_other_lanes(self):
        entered, release, other, other_callback = [asyncio.Event() for _ in range(4)]
        slow = {"kind": "room", "room_uid": "slow"}
        fast = next(
            {"kind": "room", "room_uid": str(i)} for i in range(100)
            if self.service._dispatch_lane({"kind": "room", "room_uid": str(i)})
            != self.service._dispatch_lane(slow)
        )

        async def handler(event):
            if event == slow:
                entered.set()
                await release.wait()
            else:
                other.set()

        async def healthy(event):
            if event == slow:
                other_callback.set()

        self.service.register_callback(handler)
        self.service.register_callback(healthy)
        with patch.object(config, "REALTIME_SEND_TIMEOUT_SECONDS", 2):
            await self.service._enqueue_dispatch(slow)
            await asyncio.wait_for(entered.wait(), 1)
            await asyncio.wait_for(other_callback.wait(), 1)
            await self.service._enqueue_dispatch(fast)
            await asyncio.wait_for(other.wait(), 1)
            release.set()
            await self.drain()

    async def test_fifo_survives_exception_and_timeout(self):
        seen = []

        async def handler(event):
            seen.append(event["n"])
            if event["n"] == 0:
                raise ValueError("failure")
            if event["n"] == 1:
                await asyncio.Event().wait()

        self.service.register_callback(handler)
        with patch.object(config, "REALTIME_SEND_TIMEOUT_SECONDS", 0.1):
            for n in range(4):
                await self.service._enqueue_dispatch({"kind": "user", "user_uid": "u", "n": n})
            await self.drain()
        self.assertEqual(seen, [0, 1, 2, 3])

    async def test_bounded_queue_backpressure_does_not_drop(self):
        self.service.DISPATCH_QUEUE_SIZE = 1
        entered, release = asyncio.Event(), asyncio.Event()
        seen = []

        async def handler(event):
            seen.append(event["n"])
            if event["n"] == 0:
                entered.set()
                await release.wait()

        self.service.register_callback(handler)

        def event(n):
            return {"kind": "account_control", "user_uid": "u", "n": n}

        await self.service._enqueue_dispatch(event(0))
        await asyncio.wait_for(entered.wait(), 1)
        await self.service._enqueue_dispatch(event(1))
        task = asyncio.create_task(self.service._enqueue_dispatch(event(2)))
        try:
            await asyncio.sleep(0)
            self.assertFalse(task.done())
            self.assertEqual(len(self.service._dispatch_tasks), 1)
            self.assertEqual(next(iter(self.service._dispatch_queues.values())).qsize(), 1)
        finally:
            release.set()
            await asyncio.wait_for(task, 1)
        await self.drain()
        self.assertEqual(seen, [0, 1, 2])

    async def test_shutdown_cancels_worker(self):
        entered, cancelled = asyncio.Event(), asyncio.Event()

        async def handler(event):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()

        self.service.register_callback(handler)
        await self.service._enqueue_dispatch({"kind": "account_control", "user_uid": "u"})
        await asyncio.wait_for(entered.wait(), 1)
        tasks = list(self.service._dispatch_tasks.values())
        await asyncio.wait_for(self.service.stop(), 1)
        self.assertTrue(cancelled.is_set())
        self.assertTrue(all(t.done() for t in tasks))
        self.assertFalse(self.service._dispatch_queues)

    async def test_control_self_cancellation_does_not_kill_worker(self):
        seen = []

        async def handler(event):
            seen.append(event["n"])
            if event["n"] == 0:
                asyncio.current_task().cancel()
                await asyncio.sleep(0)

        self.service.register_callback(handler)
        for n in range(2):
            await self.service._enqueue_dispatch({"kind": "account_control", "user_uid": "u", "n": n})
        await self.drain()
        self.assertEqual(seen, [0, 1])

    async def test_listener_resubscribes_with_dispatch_worker_alive(self):
        received = asyncio.Event()
        seen = []

        async def callback(event):
            seen.append(event["n"])
            if event["n"] == 2:
                received.set()

        class FakePubSub:
            def __init__(self, number, broken=False):
                self.number = number
                self.broken = broken

            async def listen(self):
                yield {"type": "message", "data": json.dumps({"kind": "user", "user_uid": "u", "n": self.number})}
                if self.broken:
                    raise ConnectionError("Redis disconnected")
                await asyncio.Event().wait()

            async def aclose(self):
                pass

            async def unsubscribe(self, channel):
                pass

            async def subscribe(self, channel):
                pass

        self.service.register_callback(callback)
        self.service._pubsub = FakePubSub(1, broken=True)
        self.service._redis = SimpleNamespace(
            pubsub=lambda **kwargs: FakePubSub(2), aclose=AsyncMock()
        )
        self.service._listener_task = asyncio.create_task(self.service._listen())
        await asyncio.wait_for(received.wait(), 3)
        await self.drain()
        self.assertEqual(seen, [1, 2])
        self.assertEqual(len(self.service._dispatch_tasks), 1)


if __name__ == "__main__":
    unittest.main()
