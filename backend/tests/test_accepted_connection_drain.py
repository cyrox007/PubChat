"""Real loopback HTTP: shutdown may not discard an already accepted request."""
import asyncio
import socket
import unittest

import uvicorn
from uvicorn.protocols.http.httptools_impl import HttpToolsProtocol

from run_server import DrainAwareServer


async def accepted_request_during_shutdown(server_type):
    accepted = asyncio.Event()

    class ObservedProtocol(HttpToolsProtocol):
        def connection_made(self, transport):
            super().connection_made(transport)
            accepted.set()

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-length", b"2")]})
        await send({"type": "http.response.body", "body": b"OK"})

    config = uvicorn.Config(app, http=ObservedProtocol, lifespan="off", log_config=None,
                            access_log=False)
    config.load()
    server = server_type(config)
    server.lifespan = config.lifespan_class(config)
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    port = listener.getsockname()[1]
    writer = None
    shutting_down = None
    try:
        await server.startup(sockets=[listener])
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        await asyncio.wait_for(accepted.wait(), 2)
        # The TCP connection is accepted, but no HTTP request cycle exists yet.
        shutting_down = asyncio.create_task(server.shutdown(sockets=[listener]))
        await asyncio.sleep(0)
        assert not server.servers[0].is_serving(), "worker did not stop accepting immediately"
        # Model pending request bytes arriving after accept as the loop enters
        # shutdown. The proxy uses a fresh connection, not a retry.
        await asyncio.sleep(0.01)
        try:
            writer.write(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            await writer.drain()
            return await asyncio.wait_for(reader.read(), 2)
        except (ConnectionError, BrokenPipeError):
            return b""
    finally:
        if writer is not None:
            writer.close()
            try:
                await writer.wait_closed()
            except ConnectionError:
                pass
        if shutting_down is not None:
            await asyncio.wait_for(shutting_down, 3)
        else:
            await server.shutdown(sockets=[listener])
        listener.close()


class AcceptedConnectionDrainTests(unittest.IsolatedAsyncioTestCase):
    async def test_preaccepted_connection_completes_http_request_during_worker_shutdown(self):
        response = await accepted_request_during_shutdown(DrainAwareServer)
        self.assertTrue(response.startswith(b"HTTP/1.1 200 OK\r\n"), "accepted HTTP request was dropped")
        self.assertTrue(response.endswith(b"\r\n\r\nOK"))
