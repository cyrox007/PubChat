import asyncio
import json
import os
import unittest
from unittest.mock import patch

from utils import realtime_trace as rt


class TraceTests(unittest.IsolatedAsyncioTestCase):
    async def test_parallel_disconnect_and_redaction(self):
        rows = []
        ids = set()

        async def handler(scope, receive, send):
            ids.add(rt.trace_id())
            await send({"type": "websocket.accept"})
            await asyncio.wait_for(self.mark(), timeout=1)
            await receive()
            await send({"type": "websocket.send", "text": "SECRET"})
            await receive()
            await send({"type": "websocket.close", "code": 1013, "reason": "SECRET"})

        async def run():
            frames = iter([{"type": "websocket.receive", "text": "SECRET"},
                           {"type": "websocket.disconnect", "code": 1001}])

            async def receive():
                return next(frames)

            async def send(message):
                return None

            await rt.RealtimeTrace(handler)(
                {"type": "websocket", "path": "/ws/v2/rooms/SECRET",
                 "headers": [(b"user-agent", b"iPhone Version/18 Safari/SECRET"),
                             (b"cookie", b"SECRET")]}, receive, send)

        with patch.object(rt, "_emit", lambda event, **kw: rows.append((event, kw))), patch.object(rt, "_running", True):
            await asyncio.gather(run(), run())
        self.assertEqual(len(ids), 2)
        self.assertFalse(rt._active)
        self.assertNotIn("SECRET", json.dumps(rows))
        self.assertEqual({d["id"] for e, d in rows if d.get("stage") == "identity"}, ids)
        self.assertEqual([d["client"] for e, d in rows if e == "begin"], ["iphone_safari"] * 2)
        self.assertEqual([(d["peer_code"], d["close_code"]) for e, d in rows if e == "end"], [(1001, 1013)] * 2)

    async def mark(self):
        rt.phase("identity")

    async def test_http_and_cancel(self):
        rows = []

        async def handler(scope, receive, send):
            if scope["type"] == "http":
                await send({"type": "http.response.start", "status": 503})
            else:
                rt.link_ticket("SECRET")
                rt.link_ticket("a" * 16)
                raise asyncio.CancelledError()

        async def send(message):
            pass

        traced = rt.RealtimeTrace(handler)
        with patch.object(rt, "_emit", lambda event, **kw: rows.append((event, kw))), patch.object(rt, "_running", True):
            await traced({"type": "http", "path": "/realtime/v2/tickets"}, None, send)
            with self.assertRaises(asyncio.CancelledError):
                await traced({"type": "websocket", "path": "/ws/v2/messenger"}, None, send)
        self.assertEqual([d["ticket_request"] for e, d in rows if e == "link"], ["a" * 16])
        self.assertEqual(rows[1][1]["status"], 503)
        self.assertEqual(rows[-1][1]["error"], "CancelledError")
        self.assertIsNone(rt.trace_id())
        self.assertFalse(rt._active)

    async def test_recorder_stops(self):
        rows = []
        with patch.dict(os.environ, PUBCHAT_RT_TRACE="1"), patch.object(rt, "_write", rows.append):
            async with rt.recorder():
                self.assertTrue(rt._running)
        self.assertFalse(rt._running)
        self.assertEqual([r["event"] for r in rows], ["start", "stop"])

    async def test_disabled(self):
        with patch.dict(os.environ, PUBCHAT_RT_TRACE="0"):
            async with rt.recorder():
                self.assertFalse(rt._running)
