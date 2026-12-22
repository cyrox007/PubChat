import asyncio
import unittest
from unittest.mock import AsyncMock, Mock, patch
from fastapi import HTTPException
from starlette.requests import Request
from views.identity.routers import check_handle_budget, lookup_handle_availability


def request_from(ip="192.0.2.41", headers=()):
    return Request({"type":"http","method":"GET","path":"/identity/v2/handle-availability",
                    "headers":list(headers),"client":(ip,34567),"server":("pubchat.local",80),"scheme":"http"})


class HandleAvailabilityTests(unittest.TestCase):
    def test_budget_and_all_failure_boundaries(self):
        async def case():
            redis = Mock()
            redis.client.eval = AsyncMock(return_value=1)
            redis.aclose = AsyncMock()
            with patch("views.identity.routers.create_redis_client", return_value=redis):
                await check_handle_budget(request_from(headers=[(b"x-forwarded-for",b"203.0.113.1")]))
                await check_handle_budget(request_from(headers=[(b"x-forwarded-for",b"203.0.113.2")]))
                await check_handle_budget(request_from("192.0.2.42"))
            keys = [args[2] for args, _ in redis.client.eval.call_args_list]
            self.assertEqual(keys[:2], keys[2:4])
            self.assertNotEqual(keys[:2], keys[4:])
            self.assertNotIn("192.0.2.41", keys[0])
            for failure, status in (([31], 429), (ConnectionError("offline"), 503)):
                redis.client.eval = AsyncMock(side_effect=failure)
                redis.aclose = AsyncMock(side_effect=RuntimeError("close"))
                with patch("views.identity.routers.create_redis_client", return_value=redis), patch("database.Database.get_session",new_callable=AsyncMock) as get:
                    with self.assertRaises(HTTPException) as raised:
                        await lookup_handle_availability("ValidName", request_from())
                    self.assertEqual(raised.exception.status_code,status)
                    get.assert_not_awaited()
            with patch("views.identity.routers.create_redis_client",side_effect=ValueError("configuration")):
                with self.assertRaises(HTTPException) as raised:
                    await check_handle_budget(request_from())
                self.assertEqual(raised.exception.status_code,503)
            async def delay(*args):
                await asyncio.sleep(10)
            for phase in ("eval","close"):
                redis.client.eval = AsyncMock(return_value=1) if phase=="close" else AsyncMock(side_effect=delay)
                redis.aclose = AsyncMock(side_effect=delay) if phase=="close" else AsyncMock()
                with patch("views.identity.routers.create_redis_client",return_value=redis):
                    with self.assertRaises(HTTPException) as raised:
                        await asyncio.wait_for(check_handle_budget(request_from()),4)
                    self.assertEqual(raised.exception.status_code,503)
        asyncio.run(case())
