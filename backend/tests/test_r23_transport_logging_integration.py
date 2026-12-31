"""R23 real Uvicorn processes: no production service or real user data."""
import asyncio
import json
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from uuid import uuid4

import httpx
import websockets
from websockets.exceptions import ConnectionClosed

from tests.test_production_reload_integration import _stop_server

BACKEND_DIR = Path(__file__).resolve().parents[1]

# Only fixed Uvicorn lifecycle messages and numeric PIDs may leave the test.
# Full-match the messages: never emit arbitrary console lines or suffixes.
_WORKER_PHASES = (
    ("parent_start", r"Started parent process \[([0-9]{1,10})\]"),
    ("parent_stop", r"Stopping parent process \[([0-9]{1,10})\]"),
    ("reloader_start", r"Started reloader process \[([0-9]{1,10})\] using WatchFiles"),
    ("reloader_stop", r"Stopping reloader process \[([0-9]{1,10})\]"),
    ("worker_start", r"Started server process \[([0-9]{1,10})\]"),
    ("worker_finish", r"Finished server process \[([0-9]{1,10})\]"),
    ("worker_terminate", r"Terminated child process \[([0-9]{1,10})\]"),
    ("worker_join", r"Waiting for child process \[([0-9]{1,10})\]"),
    ("startup_wait", r"Waiting for application startup\."),
    ("startup_complete", r"Application startup complete\."),
    ("shutdown_start", r"Shutting down"),
    ("shutdown_wait", r"Waiting for application shutdown\."),
    ("shutdown_complete", r"Application shutdown complete\."),
    ("hup", r"Received SIGHUP, restarting processes\."),
)


def _safe_failure_diagnostics(debug, failed, console):
    """Return only test frame locations and allowlisted lifecycle labels/PIDs."""
    test_functions = {"_run_mode", "_exercise", "collect_pids"}
    stack = []
    tb = failed.__traceback__
    while tb is not None:
        code = tb.tb_frame.f_code
        if os.path.abspath(code.co_filename) == os.path.abspath(__file__) and code.co_name in test_functions:
            stack.append({"function": code.co_name, "line": tb.tb_lineno})
        tb = tb.tb_next
    phases = []
    for line in console.splitlines():
        for label, pattern in _WORKER_PHASES:
            match = re.fullmatch(r"INFO:[ \t]+" + pattern, line)
            if match is not None:
                phase = {"phase": label}
                if match.lastindex:
                    phase["pid"] = int(match.group(1))
                phases.append(phase)
                break
    return {"debug": debug, "test_stack": stack, "worker_phases": phases}


class R23SafeFailureDiagnosticsTests(unittest.TestCase):
    def test_only_allowlisted_stack_and_worker_phases_are_reported(self):
        secret = "R23_SYNTHETIC_DIAGNOSTIC_SECRET"

        def collect_pids():
            sensitive_local = secret
            raise httpx.RemoteProtocolError(sensitive_local)

        try:
            collect_pids()
        except httpx.RemoteProtocolError as failed:
            diagnostic = _safe_failure_diagnostics(False, failed, "\n".join((
                "INFO:     Started parent process [123]",
                "INFO:     Started server process [124]",
                "INFO:     Application startup complete.",
                "INFO:     Received SIGHUP, restarting processes.",
                "INFO:     Terminated child process [124]",
                "INFO:     Finished server process [124]",
                "INFO:     Started server process [125]",
                "INFO:     Application startup complete.",
                "INFO:     Started server process [999] " + secret,
                "ERROR:   " + secret,
            )))
        self.assertEqual(diagnostic, {
            "debug": False,
            "test_stack": [{"function": "collect_pids", "line": collect_pids.__code__.co_firstlineno + 2}],
            "worker_phases": [
                {"phase": "parent_start", "pid": 123},
                {"phase": "worker_start", "pid": 124},
                {"phase": "startup_complete"},
                {"phase": "hup"},
                {"phase": "worker_terminate", "pid": 124},
                {"phase": "worker_finish", "pid": 124},
                {"phase": "worker_start", "pid": 125},
                {"phase": "startup_complete"},
            ],
        })
        self.assertNotIn(secret, json.dumps(diagnostic))


@unittest.skipUnless(os.getenv("PUBCHAT_R23_TRANSPORT_INTEGRATION") == "1", "R23 real transport integration is opt-in")
class R23TransportLoggingTests(unittest.TestCase):
    def test_real_transport_logs_debug_and_rolling_workers(self):
        self.assertEqual(os.getenv("DB_NAME"), "chat_ci")
        for debug in (False, True):
            with self.subTest(debug=debug):
                self._run_mode(debug)

    def _run_mode(self, debug):
        from settings import config
        # The real app exposes the static mounts, but no real site files are
        # needed. Keep all logs, including children and rotated files, isolated.
        with tempfile.TemporaryDirectory(prefix="pubchat-r23-") as directory:
            work = Path(directory)
            (work / "static").mkdir()
            (work / "uploads").mkdir()
            output = work / "process-console.log"
            listener = socket.socket()
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", 0))
            listener.listen(1024)
            port = listener.getsockname()[1]
            env = dict(os.environ, DEBUG=str(debug), PYTHONPATH=str(BACKEND_DIR),
                       SERVER_HOST="127.0.0.1", PORT=str(port),
                       SERVER_HTTP_PROTOCOL="http://", WEB_CONCURRENCY="2",
                       FORWARDED_ALLOW_IPS="127.0.0.1")
            if debug:
                # The actual development config binds its own socket and reloads.
                listener.close()
                env.pop("UVICORN_FD", None)
                inherited = ()
            else:
                listener.set_inheritable(True)
                env["UVICORN_FD"] = str(listener.fileno())
                inherited = (listener.fileno(),)
            secrets = set()
            def marker(label):
                value = "R23_SYNTHETIC_" + label + "_" + uuid4().hex
                secrets.add(value)
                return value
            # Only isolated CI credentials; check logs without ever printing
            # actual marker/password/token text even on test failure.
            for value in (config.DB_PASSWORD, config.JWT_ACCESS_SECRET_KEY,
                          config.JWT_REFRESH_SECRET_KEY, config.CSRF_SECRET_KEY):
                if value:
                    secrets.add(value)
            with output.open("wb") as stream:
                process = subprocess.Popen(
                    [sys.executable, "-m", "tests.r23_transport_probe_app"],
                    cwd=work, env=env, stdout=stream, stderr=subprocess.STDOUT,
                    start_new_session=True, pass_fds=inherited,
                )
                failed = None
                try:
                    details = asyncio.run(self._exercise(debug, port, process, marker, secrets))
                except Exception as exc:
                    failed = exc
                finally:
                    _stop_server(process)
                    listener.close()
            files = [output, *sorted(work.glob("app.log*"))]
            self.assertGreater(len(files), 1, "application file logging absent")
            captures = [(path.name, path.read_text(errors="replace")) for path in files]
            leaked = [name for name, body in captures if any(secret in body for secret in secrets)]
            self.assertEqual(leaked, [], "synthetic secret found in captured transport/application log channel(s)")
            if failed is not None:
                # Emit structured locations/phases only, after scanning every
                # captured log for synthetic secrets. Never print raw logs,
                # exception arguments, source lines or frame locals here.
                print("R23_TRANSPORT_FAILURE " + json.dumps(
                    _safe_failure_diagnostics(debug, failed, captures[0][1])), flush=True)
                # Avoid exception reprs from websocket/HTTP clients which may
                # contain URL, headers or authentication bodies.
                if isinstance(failed, AssertionError):
                    reason = str(failed)
                    if any(secret in reason for secret in secrets):
                        reason = "assertion with sensitive diagnostic removed"
                    self.fail(reason or "transport assertion failed")
                self.fail("transport exercise failed: " + type(failed).__name__)
            console = captures[0][1]
            merged = "\n".join(body for _, body in captures)
            for label in ("/service/version", "/ws/v2/messenger", "401", "500",
                          "RuntimeError", "location=", "Invalid HTTP request"):
                self.assertTrue(label in merged, "missing expected safe diagnostic " + label)
            self.assertTrue("/__ci/r23/failure/postgres" in console, "missing safe PostgreSQL route")
            self.assertTrue("/__ci/r23/failure/redis" in console, "missing safe Redis route")
            self.assertTrue("WebSocket" in console, "missing WebSocket access diagnostic")
            self.assertTrue("Application shutdown complete" in console, "missing graceful shutdown diagnostic")
            print("R23_TRANSPORT_PASS " + json.dumps(
                {"debug": debug, "files": [name for name, _ in captures],
                 "checked_secret_count": len(secrets), **details}), flush=True)

    async def _exercise(self, debug, port, process, marker, secrets):
        base = f"http://127.0.0.1:{port}"
        ws_base = f"ws://127.0.0.1:{port}"
        async with httpx.AsyncClient(base_url=base, timeout=10, trust_env=False,
                                     headers={"Connection": "close"}) as client:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                if process.poll() is not None:
                    self.fail("Uvicorn exited before readiness")
                try:
                    if (await client.get("/health/ready")).status_code == 200:
                        break
                except httpx.HTTPError:
                    pass
                await asyncio.sleep(.1)
            else:
                self.fail("Uvicorn readiness timeout")
            async def collect_pids(excluded=()):
                found = set()
                deadline = time.monotonic() + 20
                while time.monotonic() < deadline:
                    reply = await client.get("/__ci/r23/pid", params={"secret": marker("QUERY")})
                    self.assertEqual(reply.status_code, 200)
                    found.add(reply.json()["pid"])
                    if len(found - set(excluded)) >= (1 if debug else 2):
                        return sorted(found - set(excluded))
                    await asyncio.sleep(.02)
                self.fail("did not observe both distinct workers")
            before = await collect_pids()
            access_query = marker("ACCESS_QUERY")
            self.assertEqual((await client.get("/service/version", params={"token": access_query},
                headers={"Authorization": marker("AUTH_HEADER"), "Cookie": "secret="+marker("COOKIE")})).status_code, 200)
            csrf_reply = await client.get("/csrf/get")
            self.assertEqual(csrf_reply.status_code, 200)
            csrf = csrf_reply.json()["csrf_token"]
            secrets.add(csrf)
            # Distinct trusted synthetic peer in each mode, no rate-key clearing.
            forwarded = "198.51.100.141" if debug else "198.51.100.140"
            headers = {"X-CSRF-Token": csrf, "X-Forwarded-For": forwarded}
            password = marker("PASSWORD")
            short_handle = "r23" + uuid4().hex[:12]
            result = await client.post("/identity/v2/register", headers=headers,
                json={"handle": short_handle, "password": password})
            self.assertEqual(result.status_code, 201)
            access = result.json()["access_token"]
            refresh = result.cookies["refresh_token"]
            secrets.update((access, refresh))
            # Read the stored synthetic hash using an independent actual PG
            # connection in the parent and exclude its value from all logs.
            import psycopg2
            with psycopg2.connect(host=os.environ["DB_HOST"], port=os.environ["DB_PORT"],
                                  dbname=os.environ["DB_NAME"], user=os.environ["DB_USER"],
                                  password=os.environ["DB_PASSWORD"]) as db:
                with db.cursor() as cur:
                    cur.execute("SELECT hashed_password FROM users WHERE username=%s", (short_handle,))
                    secrets.add(cur.fetchone()[0])
            self.assertEqual((await client.post("/identity/v2/login", headers=headers,
                json={"identifier": short_handle, "password": marker("WRONG_PASSWORD")})).status_code, 401)
            valid = await client.post("/identity/v2/login", headers=headers,
                json={"identifier": short_handle, "password": password})
            self.assertEqual(valid.status_code, 200)
            access = valid.json()["access_token"]
            refresh = valid.cookies["refresh_token"]
            secrets.update((access, refresh))
            invalid = await client.get("/identity/v2/me", headers={"Authorization": "Bearer " + marker("INVALID_JWT")})
            self.assertEqual(invalid.status_code, 401)
            # Explicitly send signed CSRF and bad refresh cookie on isolated HTTP.
            bad_refresh = await client.post("/identity/v2/refresh",
                headers={**headers, "Cookie": "XSRF-TOKEN="+csrf+"; refresh_token="+marker("BAD_REFRESH")})
            self.assertEqual(bad_refresh.status_code, 401)
            # Invalid explicit cookie must not reset the actual client token.
            good_refresh = await client.post("/identity/v2/refresh",
                headers={**headers, "Cookie": "XSRF-TOKEN="+csrf+"; refresh_token="+refresh})
            self.assertEqual(good_refresh.status_code, 200)
            access = good_refresh.json()["access_token"]
            secrets.update((access, good_refresh.cookies["refresh_token"]))
            ticket_reply = await client.post("/realtime/v2/tickets",
                headers={**headers, "Authorization": "Bearer "+access},
                json={"target":"messenger"})
            self.assertEqual(ticket_reply.status_code, 201)
            ticket = ticket_reply.json()["ticket"]
            secrets.add(ticket)
            async with websockets.connect(ws_base+"/ws/v2/messenger?ticket="+marker("WS_QUERY"),
                additional_headers={"Authorization": "Bearer "+marker("WS_HEADER"),
                                    "Cookie": "secret="+marker("WS_COOKIE")}, open_timeout=10, proxy=None) as ws:
                await ws.send(json.dumps({"type":"auth", "protocol":2, "ticket":ticket}))
                while True:
                    message = json.loads(await asyncio.wait_for(ws.recv(), 10))
                    if message.get("type") == "realtime_ready":
                        break
            async with websockets.connect(ws_base+"/ws/v2/messenger?query="+marker("WS_BAD_QUERY"), open_timeout=10, proxy=None) as ws:
                await ws.send(json.dumps({"type":"auth","protocol":2,"ticket":marker("INVALID_TICKET")}))
                with self.assertRaises(ConnectionClosed) as closed:
                    await asyncio.wait_for(ws.recv(), 10)
                self.assertEqual(closed.exception.rcvd.code, 4401)
            async with websockets.connect(ws_base+"/ws/v2/messenger", open_timeout=10, proxy=None) as ws:
                await ws.send(marker("BAD_WS_FRAME"))
                with self.assertRaises(ConnectionClosed) as closed:
                    await asyncio.wait_for(ws.recv(), 10)
                self.assertEqual(closed.exception.rcvd.code, 4401)
            async with websockets.connect(ws_base+"/__ci/r23/ws-failure?token="+marker("WS_EXCEPTION_QUERY"), open_timeout=10, proxy=None) as ws:
                await ws.send(marker("WS_NESTED_EXCEPTION"))
                with self.assertRaises(ConnectionClosed):
                    await asyncio.wait_for(ws.recv(), 10)
            for kind in ("exception","nested","postgres","redis"):
                reply = await client.get("/__ci/r23/failure/"+kind,
                    headers={"X-R23-Probe":(marker(kind.upper()) if kind!="nested" else " ".join((marker("RECOVERY"),marker("CONFIRMATION"),marker("REDIS_CREDENTIAL"),marker("DATABASE_CREDENTIAL"))))})
                self.assertIn(reply.status_code, (500,503))
            # Raw invalid HTTP request and invalid WebSocket upgrade exercise
            # protocol logging (not fabricated LogRecords). Do not print bytes.
            reader, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.write(("@@@ "+marker("BAD_HTTP")+" HTTP/1.1\r\n\r\n").encode())
            await writer.drain()
            data = await asyncio.wait_for(reader.readline(), 5)
            self.assertTrue(b"400" in data, "invalid HTTP request was not rejected")
            writer.close()
            await writer.wait_closed()
            bad_upgrade = await client.get("/ws/v2/messenger", params={"token":marker("BAD_UPGRADE")},
                headers={"Connection":"Upgrade", "Upgrade":"websocket", "Sec-WebSocket-Version":"13",
                         "Sec-WebSocket-Key":marker("BAD_WS_KEY")})
            self.assertEqual(bad_upgrade.status_code, 400)
            self.assertEqual((await client.post("/identity/v2/logout", headers=headers)).status_code, 200)
            after = []
            if not debug:
                os.kill(process.pid, signal.SIGHUP)
                after = await collect_pids(before)
                self.assertEqual(len(after), 2)
                self.assertEqual((await client.get("/service/version",params={"token":marker("AFTER_HUP")})).status_code, 200)
                async with websockets.connect(ws_base+"/ws/v2/messenger?ticket="+marker("HUP_WS_QUERY"), open_timeout=10, proxy=None) as ws:
                    await ws.send(json.dumps({"type":"auth","protocol":2,"ticket":marker("HUP_INVALID_TICKET")}))
                    with self.assertRaises(ConnectionClosed) as closed:
                        await asyncio.wait_for(ws.recv(),10)
                    self.assertEqual(closed.exception.rcvd.code,4401)
            return {"initial_worker_pids": before, "replacement_worker_pids": after,
                    "http_and_ws": "pass", "real_postgresql_and_redis_errors": "pass"}
