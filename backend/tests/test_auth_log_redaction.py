import asyncio
import unittest
from unittest.mock import AsyncMock, Mock, patch
from starlette.requests import Request
from fastapi import Response
from components.device.model import UserDevice
from views.service import handlers


class AuthLogRedactionTests(unittest.TestCase):
    def test_device_and_legacy_refresh_never_log_synthetic_secret(self):
        async def case():
            old = "SYNTHETIC_OLD_SECRET_DO_NOT_LOG"
            new = "SYNTHETIC_NEW_SECRET_DO_NOT_LOG"
            access = "SYNTHETIC_ACCESS_SECRET_DO_NOT_LOG"
            db=AsyncMock()
            device=Mock(id="synthetic-device")
            with self.assertLogs("components.device.model",level="INFO") as logs:
                with patch.object(UserDevice,"_get_and_lock_device",new_callable=AsyncMock,return_value=device), patch.object(UserDevice,"_is_token_used",new_callable=AsyncMock,return_value=False):
                    await UserDevice.update_token(db,old,new,"192.0.2.1","synthetic")
                with patch.object(UserDevice,"find_active_by_token",new_callable=AsyncMock,return_value=device):
                    await UserDevice.deactivate_token(db,new)
                with patch.object(UserDevice,"_get_and_lock_device",new_callable=AsyncMock,side_effect=RuntimeError(new)):
                    with self.assertRaises(RuntimeError):
                        await UserDevice.update_token(db,old,new,"192.0.2.1","synthetic")
            for secret in (old,new,access):
                self.assertNotIn(secret,"\n".join(logs.output))
            request=Request({"type":"http","method":"GET","path":"/refresh","headers":[(b"cookie",f"refresh_token={old}".encode())],"client":("192.0.2.1",12345),"server":("local",80),"scheme":"http"})
            with self.assertLogs("views.service.handlers",level="INFO") as logs:
                with patch.object(handlers,"validate_refresh_token",return_value={"user_uid":"synthetic"}),patch.object(handlers,"create_access_token",return_value=access),patch.object(handlers,"create_refresh_token",return_value=new),patch.object(UserDevice,"update_token",new_callable=AsyncMock,side_effect=ValueError(new)),patch.object(UserDevice,"find_active_by_token",new_callable=AsyncMock,return_value=device):
                    result=await handlers.refresh_tokens.__wrapped__(request,Response(),db_session=db)
                    self.assertEqual(result["status"],"ok")
            for secret in (old,new,access):
                self.assertNotIn(secret,"\n".join(logs.output))
        asyncio.run(case())


    def test_r22_http_ws_and_jwt_failure_paths_never_log_payload(self):
        import logging
        import jwt
        from fastapi import FastAPI, WebSocket
        from fastapi.testclient import TestClient
        from sqlalchemy.exc import OperationalError
        from middlewares import csrf_middleware, error_handling_middleware
        from utils.jwt import validate_access_token, validate_refresh_token
        from views.realtime.ws_auth import authenticate_websocket
        from utils.logger import SafeTransportLogFilter
        from run_server import build_server_options
        secrets = tuple("SYNTHETIC_R22_"+name+"_DO_NOT_LOG" for name in (
            "PASSWORD","HASH","ACCESS","REFRESH","SESSION","AUTH_HEADER","COOKIE","SET_COOKIE","WS_TICKET","RECOVERY","CONFIRMATION","REDIS_CREDENTIAL"))
        text = " ".join(secrets)
        probe = FastAPI()
        csrf_middleware(probe)
        error_handling_middleware(probe)
        @probe.get("/error")
        async def error():
            raise RuntimeError(text)
        @probe.get("/db")
        async def db_error():
            raise OperationalError("SELECT :synthetic", {"synthetic":text}, RuntimeError(text))
        @probe.post("/csrf")
        async def csrf():
            return {}
        @probe.websocket("/socket")
        async def socket(ws: WebSocket):
            await authenticate_websocket(ws,"messenger")

        with TestClient(probe) as client, self.assertLogs(level="DEBUG") as logs:
            self.assertEqual(client.get("/error",headers={"Authorization":"Bearer "+secrets[2]}).status_code,500)
            self.assertEqual(client.get("/db",headers={"Cookie":"refresh_token="+secrets[3]}).status_code,503)
            with patch("middlewares.validate_csrf_token",side_effect=RuntimeError(text)):
                self.assertEqual(client.post("/csrf").status_code,400)
            with patch("utils.jwt._security_ready"),patch("utils.jwt.jwt.decode",side_effect=jwt.InvalidTokenError(text)):
                self.assertIsNone(validate_access_token(secrets[2]))
                self.assertIsNone(validate_refresh_token(secrets[3]))
            with patch("views.realtime.ws_auth.realtime_service.consume_ticket",new_callable=AsyncMock,side_effect=RuntimeError(text)):
                from starlette.websockets import WebSocketDisconnect
                with client.websocket_connect("/socket") as ws:
                    ws.send_json({"type":"auth","protocol":2,"ticket":secrets[8]})
                    with self.assertRaises(WebSocketDisconnect): ws.receive_json()
        output="\n".join(logs.output)
        for secret in secrets: self.assertNotIn(secret,output)
        self.assertIn("OperationalError",output)
        self.assertIn("RuntimeError",output)
        # Exact Uvicorn access/handshake LogRecord shapes, including invalid
        # clients that place credentials in query strings contrary to API.
        records=[
            logging.LogRecord("uvicorn.access",logging.INFO,__file__,1,
                '%s - "%s %s HTTP/%s" %d',("192.0.2.1","GET","/ready?token="+secrets[2],"1.1",200),None),
            logging.LogRecord("uvicorn.error",logging.INFO,__file__,1,
                '%s - "WebSocket %s" [accepted]',("192.0.2.1","/ws?ticket="+secrets[8]),None)
        ]
        for record in records:
            self.assertTrue(SafeTransportLogFilter().filter(record))
            for secret in secrets:self.assertNotIn(secret,record.getMessage())
        self.assertIn("/ready",records[0].getMessage())
        self.assertIn("200",records[0].getMessage())
        with patch("run_server.config.DEBUG",True):
            options=build_server_options()
        self.assertIn("safe_transport",options["log_config"]["handlers"]["access"]["filters"])
        self.assertEqual(options["log_config"]["loggers"]["uvicorn.asgi"]["level"],"WARNING")
