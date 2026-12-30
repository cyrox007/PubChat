"""Opt-in bounded per-worker #181 flight recorder; never inspect frame bodies."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass
import json
import os
import queue
import re
import sys
import threading
import time
from uuid import uuid4

PREFIX = "PUBCHAT_RT_DIAG "
MAX_WINDOW = 1800
MAX_EVENTS = 2048
MAX_EXPORT = 8192
MAX_LINE = 1024
_ID = re.compile(r"[0-9a-f]{32}", re.ASCII)
_TARGETS = {"ticket", "messenger", "room"}
_CLIENTS = {"iphone_safari", "iphone_other", "other"}
_STAGES = {"upgrade_accepted", "auth_frame", "ticket_validated", "identity_validated",
           "ready", "heartbeat_received", "heartbeat_processed"}
_CLOSE_CODES = {0, 1000, 1001, 1002, 1003, 1005, 1006, 1007, 1008, 1009, 1010,
                1011, 1012, 1013, 1014, 1015, 4001, 4003, 4401}
_COMMON = {"event", "pid", "ts_ms"}
_FIELDS = {
    "begin": {"attempt", "target", "client"},
    "phase": {"attempt", "stage", "elapsed_ms"},
    "link": {"attempt", "ticket_attempt"},
    "end": {"attempt", "elapsed_ms", "status", "peer_code", "close_code", "outcome"},
    "worker": {"http_busy", "http_p95_ms", "http_5xx_per_mille", "db_used", "db_limit",
               "redis_listener", "dispatch_queued", "room_pumps", "messenger_pumps",
               "queue_dropped", "lag_ms"},
    "loop_stall": {"lag_ms"},
}


def _integer(value, low=0, high=2**53):
    return type(value) is int and low <= value <= high


def _identifier(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def valid_record(row):
    """Same strict allowlist for the writer and operator export; reject extra keys."""
    if not isinstance(row, dict) or not isinstance(row.get("event"), str):
        return False
    event = row["event"]
    if event not in _FIELDS or set(row) != _COMMON | _FIELDS[event]:
        return False
    if not _integer(row["pid"], 1, 2**31 - 1) or not _integer(row["ts_ms"], 1):
        return False
    for key in ("attempt", "ticket_attempt"):
        if key in row and not _identifier(row[key]):
            return False
    if event == "begin":
        return isinstance(row["target"], str) and row["target"] in _TARGETS and isinstance(row["client"], str) and row["client"] in _CLIENTS
    if event == "phase":
        return isinstance(row["stage"], str) and row["stage"] in _STAGES and _integer(row["elapsed_ms"])
    if event == "end":
        return (_integer(row["elapsed_ms"]) and _integer(row["status"], 0, 599)
                and (row["status"] == 0 or row["status"] >= 100)
                and type(row["peer_code"]) is int and row["peer_code"] in _CLOSE_CODES
                and type(row["close_code"]) is int and row["close_code"] in _CLOSE_CODES
                and isinstance(row["outcome"], str) and row["outcome"] in {"returned", "cancelled", "error"})
    if event == "worker":
        return type(row["redis_listener"]) is bool and all(_integer(row[key]) for key in _FIELDS[event] - {"redis_listener"})
    if event == "loop_stall":
        return _integer(row["lag_ms"])
    return True


def _configured_deadline():
    if os.getenv("PUBCHAT_RT_TRACE") != "1":
        return None
    try:
        until = int(os.getenv("PUBCHAT_RT_TRACE_UNTIL", ""))
    except ValueError:
        return None
    now = time.time()
    # Absolute UTC deadline prevents restarts from rearming an expired window.
    return until if now < until <= now + MAX_WINDOW else None


class Recorder:
    def __init__(self, until, *, max_events=MAX_EVENTS, queue_size=128, sink=None):
        self.until = until
        self.monotonic_until = time.monotonic() + min(MAX_WINDOW, max(0, until - time.time()))
        self.maximum = max(1, min(MAX_EVENTS, max_events))
        self.events = queue.Queue(maxsize=max(1, min(128, queue_size)))
        self.lock = threading.Lock()
        self.budget_used = 0
        self.dropped = 0
        self.tick = time.monotonic()
        self.stop = threading.Event()
        self.sink = sink or self._write
        self.thread = threading.Thread(target=self._writer, name="rt-incident-recorder", daemon=True)

    def active(self):
        return (not self.stop.is_set() and time.time() < self.until
                and time.monotonic() < self.monotonic_until and self.budget_used < self.maximum)

    @staticmethod
    def _write(row):
        print(PREFIX + json.dumps(row, separators=(",", ":"), ensure_ascii=True), file=sys.stderr, flush=True)

    def emit(self, event, **fields):
        if not self.active():
            return False
        row = dict(event=event, pid=os.getpid(), ts_ms=int(time.time() * 1000), **fields)
        if not valid_record(row):
            return False
        with self.lock:
            if not self.active():
                return False
            # Even dropped attempts consume budget, so a blocked output
            # stream cannot keep generating allocation/locking work forever.
            self.budget_used += 1
            try:
                self.events.put_nowait(row)
            except queue.Full:
                self.dropped = min(self.dropped + 1, 2**31 - 1)
                return False
        return True

    def _writer(self):
        last_stall = 0.0
        while self.active() or not self.events.empty():
            try:
                row = self.events.get(timeout=0.5)
            except queue.Empty:
                row = None
            if row is not None:
                try:
                    self.sink(row)
                except Exception:
                    pass  # diagnostic output cannot fail the application
            now = time.monotonic()
            if now - self.tick > 5 and now - last_stall >= 10:
                self.emit("loop_stall", lag_ms=int((now - self.tick) * 1000))
                last_stall = now


@dataclass
class Attempt:
    key: str
    target: str
    started: float
    recorder: Recorder
    last_heartbeat: float | None = None

    def elapsed(self):
        return int(max(0, time.monotonic() - self.started) * 1000)

    def phase(self, stage):
        return self.recorder.emit("phase", attempt=self.key, stage=stage, elapsed_ms=self.elapsed())


_current: ContextVar[Attempt | None] = ContextVar("incident_attempt", default=None)
_recorder: Recorder | None = None


def ticket_trace_id():
    attempt = _current.get()
    return attempt.key if attempt and attempt.target == "ticket" and attempt.recorder.active() else None


def link_ticket(key):
    attempt = _current.get()
    if attempt and attempt.target != "ticket" and _identifier(key):
        attempt.recorder.emit("link", attempt=attempt.key, ticket_attempt=key)


def phase(stage):
    attempt = _current.get()
    if attempt:
        attempt.phase(stage)


def heartbeat_received():
    attempt = _current.get()
    if not attempt or not attempt.recorder.active():
        return False
    now = time.monotonic()
    if attempt.last_heartbeat is not None and now - attempt.last_heartbeat < 30:
        return False
    attempt.last_heartbeat = now
    return attempt.phase("heartbeat_received")


def heartbeat_processed(sample):
    if sample:
        phase("heartbeat_processed")


def _client(headers):
    # Raw UA is consulted transiently only; never retained in an event or attempt.
    ua = next((v[:512].lower() for k, v in headers if k.lower() == b"user-agent"), b"")
    if b"iphone" not in ua:
        return "other"
    if (b"version/" in ua and b"safari/" in ua and
            not any(x in ua for x in (b"crios/", b"fxios/", b"edgios/", b"opios/"))):
        return "iphone_safari"
    return "iphone_other"


def _target(scope):
    path = scope.get("path", "")
    if scope["type"] == "http" and scope.get("method") == "POST" and path in {"/realtime/v2/tickets", "/realtime/v2/tickets/"}:
        return "ticket"
    if scope["type"] == "websocket":
        if path == "/ws/v2/messenger":
            return "messenger"
        if path.startswith("/ws/v2/rooms/") and path.count("/") == 4:
            return "room"
    return None


def _close_code(value):
    return value if type(value) is int and value in _CLOSE_CODES else 0


class RealtimeTrace:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        recorder = _recorder
        if not recorder or not recorder.active():
            return await self.app(scope, receive, send)
        target = _target(scope)
        if not target:
            return await self.app(scope, receive, send)
        attempt = Attempt(uuid4().hex, target, time.monotonic(), recorder)
        if not recorder.emit("begin", attempt=attempt.key, target=target, client=_client(scope.get("headers", ()))):
            return await self.app(scope, receive, send)
        marker = _current.set(attempt)
        status = peer_code = close_code = 0
        outcome = "returned"

        async def observed_receive():
            nonlocal peer_code
            message = await receive()
            if message["type"] == "websocket.disconnect":
                peer_code = _close_code(message.get("code"))
            return message

        async def observed_send(message):
            nonlocal status, close_code
            kind = message["type"]
            if kind in {"http.response.start", "websocket.http.response.start"}:
                candidate = message.get("status")
                status = candidate if _integer(candidate, 100, 599) else 0
            elif kind == "websocket.close":
                close_code = _close_code(message.get("code", 1000))
            await send(message)
            if kind == "websocket.accept":
                attempt.phase("upgrade_accepted")

        try:
            return await self.app(scope, observed_receive, observed_send)
        except asyncio.CancelledError:
            outcome = "cancelled"
            raise
        except BaseException:
            outcome = "error"
            raise
        finally:
            _current.reset(marker)
            recorder.emit("end", attempt=attempt.key, elapsed_ms=attempt.elapsed(),
                          status=status, peer_code=peer_code, close_code=close_code, outcome=outcome)


def _snapshot():
    from components.realtime import realtime_service
    from database import Database
    from settings import config
    from socket_manager import private_manager, room_manager
    from utils.http_metrics import http_runtime_metrics

    http = http_runtime_metrics.snapshot()
    listener = realtime_service._listener_task
    return dict(
        http_busy=http["in_flight_requests"],
        http_p95_ms=int(http["sample"]["latency_ms"]["p95"]),
        http_5xx_per_mille=int(http["sample"]["error_5xx_percent"] * 10),
        db_used=Database._engine.pool.checkedout() if Database._engine is not None else 0,
        db_limit=config.DB_POOL_SIZE + config.DB_POOL_MAX_OVERFLOW,
        redis_listener=listener is not None and not listener.done(),
        dispatch_queued=sum(q.qsize() for q in realtime_service._dispatch_queues.values()),
        room_pumps=len(room_manager.outbound_pumps),
        messenger_pumps=len(private_manager.outbound_pumps),
    )


async def _monitor(recorder):
    last_sample = 0.0
    while recorder.active():
        await asyncio.sleep(1)
        now = time.monotonic()
        lag = max(0, int((now - recorder.tick - 1) * 1000))
        recorder.tick = now
        if now - last_sample >= 10 and recorder.active():
            try:
                recorder.emit("worker", lag_ms=lag, queue_dropped=recorder.dropped, **_snapshot())
            except Exception:
                pass
            last_sample = now


@asynccontextmanager
async def incident_recorder():
    global _recorder
    until = _configured_deadline()
    if until is None:
        yield
        return
    recorder = Recorder(until)
    try:
        recorder.thread.start()
    except RuntimeError:
        # Resource-limited worker must still start without optional diagnostics.
        yield
        return
    _recorder = recorder
    task = asyncio.create_task(_monitor(recorder))
    try:
        yield
    finally:
        _recorder = None
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        recorder.stop.set()
        await asyncio.to_thread(recorder.thread.join, 1)


def export_records(lines, output, limit=MAX_EXPORT):
    count = 0
    for line in lines:
        if count >= min(limit, MAX_EXPORT) or len(line) > MAX_LINE or not line.startswith(PREFIX):
            continue
        try:
            row = json.loads(line[len(PREFIX):])
        except (ValueError, RecursionError):
            continue
        if valid_record(row):
            print(json.dumps(row, separators=(",", ":"), ensure_ascii=True), file=output)
            count += 1
    return count


if __name__ == "__main__":
    if sys.argv[1:] != ["--export"]:
        sys.exit("usage: realtime_trace.py --export")
    if not export_records(sys.stdin, sys.stdout):
        sys.exit("No valid PUBCHAT_RT_DIAG records in the bounded window.")
