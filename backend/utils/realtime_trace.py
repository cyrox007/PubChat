"""Per-worker flight recorder. No network probes or frame/body inspection."""
import asyncio
import json
import os
import queue
import sys
import threading
import time
from collections import Counter
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from uuid import uuid4

_current = ContextVar("realtime_trace", default=None)
_active = {}
_totals = Counter()
_events = queue.Queue(maxsize=1024)
_running = False
_tick = 0.0
_dropped = 0


def _write(record):
    try:
        print("PUBCHAT_RT " + json.dumps(record, separators=(",", ":")), file=sys.stderr, flush=True)
    except Exception:
        pass


def _emit(event, **fields):
    global _dropped
    try:
        _events.put_nowait(dict(event=event, pid=os.getpid(), ts=round(time.time(), 3), **fields))
    except queue.Full:
        _dropped += 1


def _writer(stop):
    # This thread can still report a stalled asyncio loop if the GIL is available.
    last_warning = 0.0
    while not stop.is_set() or not _events.empty():
        try:
            _write(_events.get(timeout=0.5))
        except queue.Empty:
            pass
        now = time.monotonic()
        if not stop.is_set() and now - _tick > 5 and now - last_warning >= 5:
            _write(dict(event="loop_stall", pid=os.getpid(), ts=round(time.time(), 3),
                        lag_ms=int((now - _tick) * 1000)))
            last_warning = now


def trace_id():
    return (_current.get() or {}).get("id")


def link_ticket(key):
    if trace_id() and isinstance(key, str) and len(key) == 16 and all(c in "0123456789abcdef" for c in key):
        _emit("link", id=trace_id(), ticket_request=key)


def count_bus_event():
    if _running:
        _totals["redis_events"] += 1


def phase(name):
    trace = _current.get()
    if trace is None or trace["id"] not in _active:
        return
    now = time.monotonic()
    _emit("phase", id=trace["id"], stage=name, previous=trace["stage"],
          previous_ms=int((now - trace["since"]) * 1000))
    trace.update(stage=name, since=now)


def _client(headers):
    ua = next((v.lower() for k, v in headers if k == b"user-agent"), b"")
    if b"iphone" in ua:
        if b"version/" in ua and b"safari/" in ua:
            return "iphone_safari"
        return "iphone_other"
    if b"android" in ua or b"okhttp" in ua:
        return "android_or_okhttp"
    return "other"


class RealtimeTrace:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "").rstrip("/")
        if not _running:
            return await self.app(scope, receive, send)
        if scope["type"] == "http" and path.endswith("/realtime/v2/tickets"):
            target = "ticket"
        elif scope["type"] == "websocket" and "/ws/v2/" in path:
            target = "room" if "/rooms/" in path else "messenger" if path.endswith("/messenger") else "other"
        else:
            return await self.app(scope, receive, send)

        key = uuid4().hex[:16]
        started = time.monotonic()
        trace = dict(id=key, stage="entry", since=started)
        _active[key] = trace
        token = _current.set(trace)
        _emit("begin", id=key, target=target, client=_client(scope.get("headers", ())))
        outcome = {}

        async def observed_receive():
            message = await receive()
            if message["type"] == "websocket.disconnect":
                outcome["peer_code"] = message.get("code")
            elif message["type"] == "websocket.receive":
                _totals["ws_in"] += 1
            return message

        async def observed_send(message):
            kind = message["type"]
            if kind == "http.response.start":
                outcome["status"] = message["status"]
            elif kind == "websocket.close":
                outcome["close_code"] = message.get("code", 1000)
                phase("closing")
            await send(message)
            if kind == "websocket.send":
                _totals["ws_out"] += 1
            if kind == "websocket.accept":
                phase("await_auth")

        try:
            return await self.app(scope, observed_receive, observed_send)
        except BaseException as exc:
            outcome["error"] = type(exc).__name__
            raise
        finally:
            _current.reset(token)
            _active.pop(key, None)
            _emit("end", id=key, stage=trace["stage"],
                  elapsed_ms=int((time.monotonic() - started) * 1000), **outcome)


def _snapshot():
    from components.realtime import realtime_service
    from database import Database
    from settings import config
    from socket_manager import private_manager, room_manager
    from utils.http_metrics import http_runtime_metrics

    http = http_runtime_metrics.snapshot()
    listener = realtime_service._listener_task
    data = dict(http_busy=http["in_flight_requests"], http_done=http["total_requests_since_process_start"],
                http_p95_ms=http["sample"]["latency_ms"]["p95"],
                http_5xx_pct=http["sample"]["error_5xx_percent"],
                redis_listener=listener is not None and not listener.done(),
                room_pumps=len(room_manager.outbound_pumps),
                messenger_pumps=len(private_manager.outbound_pumps),
                db_limit=config.DB_POOL_SIZE + config.DB_POOL_MAX_OVERFLOW)
    if Database._engine is not None:
        data["db_used"] = Database._engine.pool.checkedout()
    return data


async def _monitor():
    global _tick
    count = 0
    while True:
        await asyncio.sleep(1)
        now = time.monotonic()
        lag = max(0, int((now - _tick - 1) * 1000))
        _tick = now
        count += 1
        if count % 5 and lag < 1000:
            continue
        stages = Counter(t["stage"] for t in _active.values())
        oldest = min((t for t in _active.values() if t["stage"] != "serving"),
                     key=lambda t: t["since"], default=None)
        try:
            fields = _snapshot()
        except Exception as exc:
            fields = {"sample_error": type(exc).__name__}
        if oldest:
            fields.update(oldest=oldest["id"], waiting_ms=int((now - oldest["since"]) * 1000))
        _emit("worker", lag_ms=lag, stages=dict(stages), dropped=_dropped, **_totals, **fields)


@asynccontextmanager
async def recorder():
    global _running, _tick
    if os.getenv("PUBCHAT_RT_TRACE", "1") == "0":
        yield
        return
    stop = threading.Event()
    _tick = time.monotonic()
    thread = threading.Thread(target=_writer, args=(stop,), name="rt-recorder", daemon=True)
    thread.start()
    _running = True
    task = asyncio.create_task(_monitor())
    _emit("start")
    try:
        yield
    finally:
        _running = False
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        _emit("stop", dropped=_dropped)
        stop.set()
        await asyncio.to_thread(thread.join, 1)
