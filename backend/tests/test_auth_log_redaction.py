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
