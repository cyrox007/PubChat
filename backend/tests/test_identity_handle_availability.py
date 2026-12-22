import asyncio
import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi import HTTPException, Response
from starlette.requests import Request

from app import app
from views.identity.routers import check_handle_budget


def request_from():
    return Request({
        "type": "http", "method": "GET", "path": "/identity/v2/handle-availability",
        "headers": [], "client": ("192.0.2.41", 34567),
        "server": ("pubchat.local", 80), "scheme": "http",
    })


class HandleAvailabilityTests(unittest.TestCase):
    def test_budget_is_shared_and_failure_never_queries_database(self):
        async def case():
            redis = Mock()
            redis.client.eval = AsyncMock(return_value=1)
            redis.aclose = AsyncMock()
            with patch("views.identity.routers.create_redis_client", return_value=redis):
                await check_handle_budget(request_from())
            self.assertEqual(redis.client.eval.await_count, 2)
            for args, _ in redis.client.eval.call_args_list:
                self.assertIn("pubchat:identity:handle_preflight:", args[2])
                self.assertNotIn("192.0.2.41", args[2])
            redis.aclose.assert_awaited_once()

            route = next(item for item in app.routes if item.path == "/identity/v2/handle-availability")
            db = Mock()
            db.execute = AsyncMock()
            for failure, status in (([31], 429), (ConnectionError("offline"), 503)):
                redis.client.eval = AsyncMock(side_effect=failure)
                with patch("views.identity.routers.create_redis_client", return_value=redis):
                    with self.assertRaises(HTTPException) as raised:
                        await route.endpoint("ValidName", request_from(), Response(), db)
                self.assertEqual(raised.exception.status_code, status)
                db.execute.assert_not_awaited()

            result = Mock()
            result.scalar_one_or_none.return_value = "existing"
            db.execute.return_value = result
            response = Response()
            with patch("views.identity.routers.check_handle_budget", new_callable=AsyncMock) as budget:
                answer = await route.endpoint("ValidName", request_from(), response, db)
            budget.assert_awaited_once()
            self.assertEqual(answer, {"available": False})
            self.assertEqual(response.headers["cache-control"], "no-store")
        asyncio.run(case())
