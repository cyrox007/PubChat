import unittest
from fastapi.testclient import TestClient
from unittest.mock import patch
from app import app


class EmailAvailabilityContractTests(unittest.TestCase):
    def test_public_preflight_contract(self):
        client = TestClient(app)
        csrf = client.get("/csrf/get").json()["csrf_token"]
        headers = {"X-CSRF-Token": csrf}
        with patch("database.Database.get_session",side_effect=AssertionError("unexpected DB lookup")), patch("views.identity.routers.create_redis_client",side_effect=AssertionError("unexpected Redis")):
            for path,key in (("/identity/v2/email-availability","available"),("/users/check-email","isUnique")):
                replies = [client.post(path,json={"email":value},headers=headers) for value in ("existing@example.com","new@example.com")]
                self.assertEqual([r.status_code for r in replies],[200,200])
                self.assertEqual(replies[0].json(),replies[1].json())
                self.assertIsNone(replies[0].json()[key])
            replies = [client.post("/users/check-phone",json={"phone":value},headers=headers) for value in ("+79123456789","+79223456789")]
            self.assertEqual(replies[0].json(),replies[1].json())
            self.assertIsNone(replies[0].json()["isUnique"])
