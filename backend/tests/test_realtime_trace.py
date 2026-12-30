"""Flight recorder boundaries, strict export and no behavior changes."""
import asyncio
import io
import json
import os
import time
import unittest
from unittest.mock import patch

from utils import realtime_trace as trace


class RealtimeTraceTests(unittest.TestCase):
    def test_explicit_absolute_bounded_window(self):
        now = int(time.time())
        for env in ({}, {"PUBCHAT_RT_TRACE": "1"}, {"PUBCHAT_RT_TRACE_UNTIL": str(now + 60)},
                    {"PUBCHAT_RT_TRACE": "1", "PUBCHAT_RT_TRACE_UNTIL": str(now - 1)},
                    {"PUBCHAT_RT_TRACE": "1", "PUBCHAT_RT_TRACE_UNTIL": str(now + 3600)},
                    {"PUBCHAT_RT_TRACE": "1", "PUBCHAT_RT_TRACE_UNTIL": "bad"}):
            with patch.dict(os.environ, env, clear=True):
                self.assertIsNone(trace._configured_deadline())
        with patch.dict(os.environ, {"PUBCHAT_RT_TRACE": "1", "PUBCHAT_RT_TRACE_UNTIL": str(now + 60)}, clear=True):
            self.assertEqual(trace._configured_deadline(), now + 60)

    def test_default_and_thread_failure_do_not_start_or_break_application(self):
        async def run():
            with patch.dict(os.environ, {}, clear=True), patch.object(trace, "Recorder", side_effect=AssertionError("disabled must not allocate")):
                async with trace.incident_recorder():
                    self.assertIsNone(trace._recorder)
            env = {"PUBCHAT_RT_TRACE": "1", "PUBCHAT_RT_TRACE_UNTIL": str(int(time.time()) + 60)}
            with patch.dict(os.environ, env, clear=True), patch.object(trace.threading.Thread, "start", side_effect=RuntimeError("thread unavailable")):
                async with trace.incident_recorder():
                    self.assertIsNone(trace._recorder)
        asyncio.run(run())

    def test_expiry_volume_and_queue_bounds(self):
        recorder = trace.Recorder(time.time() + 60, max_events=3, queue_size=1)
        self.assertTrue(recorder.emit("loop_stall", lag_ms=5000))
        self.assertFalse(recorder.emit("loop_stall", lag_ms=6000))
        self.assertEqual(recorder.dropped, 1)
        recorder.events.get_nowait()
        self.assertTrue(recorder.emit("loop_stall", lag_ms=7000))
        self.assertFalse(recorder.emit("loop_stall", lag_ms=8000))
        recorder = trace.Recorder(time.time() + 0.02)
        time.sleep(0.03)
        self.assertFalse(recorder.emit("loop_stall", lag_ms=5000))

    def test_writer_export_strict_allowlist(self):
        valid = dict(event="begin", pid=1, ts_ms=123, attempt="a"*32, target="ticket", client="iphone_safari")
        cases = [
            "raw log SECRET",
            trace.PREFIX + json.dumps({**valid, "cookie": "SECRET"}),
            trace.PREFIX + json.dumps({**valid, "client": "untrusted UA SECRET"}),
            trace.PREFIX + json.dumps({**valid, "attempt": "SECRET"}),
            trace.PREFIX + json.dumps({**valid, "event": []}),
            trace.PREFIX + json.dumps({**valid, "pid": True}),
            trace.PREFIX + json.dumps({**valid, "target": []}),
            trace.PREFIX + json.dumps(valid),
            trace.PREFIX + json.dumps(valid),
        ]
        output = io.StringIO()
        count = trace.export_records(cases, output, limit=1)
        self.assertEqual(count, 1)
        self.assertEqual(json.loads(output.getvalue()), valid)
        self.assertNotIn("SECRET", output.getvalue())

    def test_asgi_correlation_redaction_and_transparency(self):
        async def run():
            recorder = trace.Recorder(time.time() + 60)
            sent, received, ticket_keys = [], [], []
            ua = b"Mozilla iPhone Version/18.0 Safari/605.1.15 PRIVATE_UA"

            async def app(scope, receive, send):
                if scope["type"] == "http":
                    ticket_keys.append(trace.ticket_trace_id())
                    await send({"type": "http.response.start", "status": 201, "headers": [(b"set-cookie", b"PRIVATE_COOKIE")]})
                    await send({"type": "http.response.body", "body": b"PRIVATE_TICKET"})
                else:
                    await send({"type": "websocket.accept"})
                    received.append(await receive())
                    trace.phase("auth_frame")
                    trace.link_ticket(ticket_keys[0])
                    trace.phase("ticket_validated")
                    trace.phase("identity_validated")
                    trace.phase("ready")
                    sample = trace.heartbeat_received()
                    trace.heartbeat_processed(sample)
                    self.assertFalse(trace.heartbeat_received())
                    await send({"type": "websocket.send", "text": "PRIVATE_CONTENT"})
                    received.append(await receive())
                    await send({"type": "websocket.close", "code": 1000, "reason": "PRIVATE_REASON"})

            async def send(message):
                sent.append(message)

            incoming = iter([{"type": "websocket.receive", "text": "PRIVATE_TICKET"},
                             {"type": "websocket.disconnect", "code": 1001, "reason": "PRIVATE_REASON"}])
            async def receive():
                return next(incoming)
            scope = {"headers": [(b"user-agent", ua), (b"authorization", b"PRIVATE_AUTH")],
                     "client": ("192.0.2.9", 123), "query_string": b"PRIVATE_QUERY"}
            wrapper = trace.RealtimeTrace(app)
            with patch.object(trace, "_recorder", recorder):
                await wrapper({**scope, "type": "http", "method": "POST", "path": "/realtime/v2/tickets"}, receive, send)
                await wrapper({**scope, "type": "websocket", "path": "/ws/v2/rooms/PRIVATE_ROOM"}, receive, send)
            rows = []
            while not recorder.events.empty():
                rows.append(recorder.events.get_nowait())
            self.assertTrue(all(trace.valid_record(row) for row in rows))
            serialized = json.dumps(rows)
            self.assertNotIn("PRIVATE_", serialized)
            self.assertNotIn("192.0.2.9", serialized)
            self.assertEqual([r["client"] for r in rows if r["event"] == "begin"], ["iphone_safari", "iphone_safari"])
            link = next(r for r in rows if r["event"] == "link")
            self.assertEqual(link["ticket_attempt"], ticket_keys[0])
            self.assertEqual([r["stage"] for r in rows if r["event"] == "phase"],
                ["upgrade_accepted", "auth_frame", "ticket_validated", "identity_validated", "ready", "heartbeat_received", "heartbeat_processed"])
            end = [r for r in rows if r["event"] == "end"]
            self.assertEqual((end[0]["status"], end[1]["peer_code"], end[1]["close_code"]), (201, 1001, 1000))
            self.assertEqual(received[0]["text"], "PRIVATE_TICKET")
            self.assertEqual(sent[-1]["reason"], "PRIVATE_REASON")
            self.assertIsNone(trace.ticket_trace_id())
            # Inactive recorder does not wrap traffic or issue a correlation ID.
            with patch.object(trace, "_recorder", None):
                await wrapper({**scope, "type": "http", "method": "POST", "path": "/realtime/v2/tickets"}, receive, send)
            self.assertIsNone(ticket_keys[-1])
        asyncio.run(run())

    def test_background_writer_stall_marker_is_bounded(self):
        output = []
        recorder = trace.Recorder(time.time() + 10, max_events=1, sink=output.append)
        recorder.tick -= 6
        recorder.thread.start()
        recorder.thread.join(2)
        recorder.stop.set()
        recorder.thread.join(1)
        self.assertEqual(len(output), 1)
        self.assertEqual(output[0]["event"], "loop_stall")
        self.assertTrue(trace.valid_record(output[0]))
