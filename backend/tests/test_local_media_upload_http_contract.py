"""No storage, database or production access for these gate/body tests."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi import FastAPI, HTTPException, Request

from run_server import build_server_options
from settings import config
from views.media.local_upload_routers import _peer_is_local, _read_body, install


def valid_config(root):
    return {
        "LOCAL_MEDIA_UPLOAD_API_ENABLED": True, "LOCAL_MEDIA_UPLOAD_ROOT": str(root),
        "DEBUG": True, "DB_NAME": "chat_ci", "DB_HOST": "127.0.0.1",
        "SERVER_ADDR": "127.0.0.1", "FRONTEND_URL": ["http://127.0.0.1:5173"],
        "REDIS_URL": "redis://127.0.0.1:6379/0", "REDIS_SENTINEL_NODES": "",
    }


def request(chunks=(), headers=(), peer="127.0.0.1"):
    values = iter(chunks)
    async def receive():
        try:
            return {"type":"http.request","body": next(values),"more_body":True}
        except StopIteration:
            return {"type":"http.request","body":b"","more_body":False}
    return Request({"type":"http","method":"POST","path":"/","scheme":"http",
                    "headers":[(b"host",b"127.0.0.1"),*headers],
                    "client":(peer,1234),"server":("127.0.0.1",9000),"query_string":b""}, receive)


class LocalMediaUploadHttpContract(unittest.TestCase):
    def test_default_absent_and_invalid_config_never_provisions_root(self):
        with TemporaryDirectory() as folder:
            root = Path(folder) / "not-created"
            with patch.object(config, "LOCAL_MEDIA_UPLOAD_API_ENABLED", False), patch.object(config, "LOCAL_MEDIA_UPLOAD_ROOT", str(root)):
                app = FastAPI()
                install(app)
                self.assertFalse(any("/media/v1/local-uploads" in route.path for route in app.routes))
                self.assertFalse(root.exists())
            settings = valid_config(root)
            with patch.dict(os.environ, {"SERVER_HOST":"127.0.0.1","UVICORN_FD":""}):
                with patch.multiple(config, **settings):
                    with self.assertRaises(ValueError):
                        install(FastAPI())  # never automatically mkdir
                    self.assertFalse(root.exists())
                    root.mkdir(mode=0o700)
                    app = FastAPI()
                    install(app)
                    paths = {route.path for route in app.routes if "/media/v1/local-uploads" in route.path}
                    self.assertEqual(paths, {"/media/v1/local-uploads","/media/v1/local-uploads/{request_uid}",
                                            "/media/v1/local-uploads/{request_uid}/abort"})
                    options = build_server_options()
                    self.assertFalse(options["proxy_headers"])
                    self.assertEqual(options["forwarded_allow_ips"], "")
                    self.assertEqual(options["host"], "127.0.0.1")
                for bad in [{"DEBUG":False},{"DB_NAME":"chat"},{"DB_HOST":"example.net"},
                            {"SERVER_ADDR":"0.0.0.0"},{"FRONTEND_URL":["https://example.net"]},
                            {"REDIS_URL":"redis://example.net:6379"},{"REDIS_SENTINEL_NODES":"remote:26379"}]:
                    with self.subTest(bad=bad),patch.multiple(config, **{**settings,**bad}),self.assertRaises(RuntimeError):
                        install(FastAPI())
                with patch.dict(os.environ,{"SERVER_HOST":"0.0.0.0"}),patch.multiple(config,**settings),self.assertRaises(RuntimeError):
                    install(FastAPI())
                with patch.multiple(config,**{**settings,"LOCAL_MEDIA_UPLOAD_ROOT":str(Path.cwd())}),self.assertRaises(ValueError):
                    install(FastAPI())

    def test_forwarded_peer_is_never_loopback_admission(self):
        self.assertTrue(_peer_is_local(request()))
        self.assertFalse(_peer_is_local(request(peer="198.51.100.10")))
        for header in (b"x-forwarded-for",b"forwarded",b"x-real-ip",b"x-forwarded-proto",b"via"):
            self.assertFalse(_peer_is_local(request(headers=[(header,b"127.0.0.1")])))
        self.assertFalse(_peer_is_local(request(headers=[(b"origin",b"https://example.net")])))

    def test_even_trusted_proxy_rewrite_is_rejected(self):
        import httpx
        from starlette.responses import Response
        from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

        async def app(scope, receive, send):
            # A deliberately trusted proxy middleware has rewritten a remote
            # peer to loopback. The route must still reject the header.
            self.assertEqual(scope["client"][0], "127.0.0.1")
            self.assertFalse(_peer_is_local(Request(scope, receive)))
            await Response(status_code=404)(scope, receive, send)

        async def run():
            proxied = ProxyHeadersMiddleware(app, trusted_hosts="*")
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=proxied,client=("198.51.100.2",12345)),
                base_url="http://127.0.0.1",
            ) as client:
                self.assertEqual((await client.get("/",headers={"X-Forwarded-For":"127.0.0.1"})).status_code,404)
        asyncio.run(run())

    def test_bounded_stream_checks_before_and_after_read(self):
        async def run():
            self.assertEqual(await _read_body(request([b"ab",b"cd"]),4),b"abcd")
            for headers,chunks,status in [
                ([(b"content-length",b"5")],[],413),
                ([],[b"ab",b"cde"],413),
                ([(b"content-length",b"4")],[b"ab"],400),
                ([(b"content-length",b"2"),(b"content-length",b"2")],[b"ab"],400),
                ([(b"content-encoding",b"gzip")],[b"abcd"],415),
            ]:
                with self.subTest(status=status),self.assertRaises(HTTPException) as caught:
                    await _read_body(request(chunks,headers),4)
                self.assertEqual(caught.exception.status_code,status)
        asyncio.run(run())
