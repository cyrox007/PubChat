import asyncio
import threading
import unittest
from unittest.mock import patch
from fastapi import HTTPException
from passlib.context import CryptContext
from settings import config
from utils.password import hash_password, verify_password, _run_password_work, password_workload


class PasswordContractTests(unittest.TestCase):
    def test_rollout_old_writer_and_dual_reader(self):
        old = CryptContext(schemes=["bcrypt"])
        with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
            legacy = hash_password("safe-password")
            self.assertTrue(old.verify("safe-password",legacy))
            self.assertTrue(verify_password("safe-password",legacy))
            with self.assertRaises(HTTPException) as raised:
                hash_password("я"*40)
            self.assertEqual(raised.exception.status_code,422)
        with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt_sha256"):
            for prefix in ("a"*72, "я"*36):
                original = prefix+"first"
                different = prefix+"other"
                legacy_hash = old.hash(original)
                self.assertTrue(old.verify(different, legacy_hash))
                self.assertTrue(verify_password(original, legacy_hash))
                encoded = hash_password(original)
                self.assertTrue(encoded.startswith("$bcrypt-sha256$"))
                self.assertTrue(verify_password(original, encoded))
                self.assertFalse(verify_password(different, encoded))
            password = "😀"*128
            encoded = hash_password(password)
            self.assertTrue(verify_password(password, encoded))
            self.assertFalse(verify_password(password[:-1]+"😁", encoded))
            with self.assertRaises(ValueError):
                old.verify(password,encoded)
        with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
            self.assertTrue(verify_password(password,encoded))

    def test_bounded_cancellation_does_not_release_running_thread(self):
        async def case():
            release = threading.Event()
            entered = threading.Event()
            def blocking():
                entered.set()
                release.wait(5)
                return True
            tasks = [asyncio.create_task(_run_password_work(blocking, lane=lane)) for lane in ('registration','login')]
            try:
                for _ in range(100):
                    if password_workload()["active"] == 2 and entered.is_set(): break
                    await asyncio.sleep(.01)
                self.assertEqual(password_workload()["active"],2)
                tasks[0].cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await tasks[0]
                tasks[1].cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await tasks[1]
                self.assertEqual(password_workload()["active"],2)
                waiting = [asyncio.create_task(_run_password_work(blocking,lane=lane)) for lane in ('registration','login') for _ in range(6 if lane=='registration' else 2)]
                await asyncio.sleep(.05)
                self.assertEqual(password_workload()["waiting"],8)
                with self.assertRaises(HTTPException) as raised:
                    await _run_password_work(blocking)
                self.assertEqual(raised.exception.status_code,503)
                for task in waiting: task.cancel()
                await asyncio.gather(*waiting,return_exceptions=True)
                self.assertEqual(password_workload()["waiting"],0)
            finally:
                release.set()
                await asyncio.gather(*tasks,return_exceptions=True)
                for _ in range(100):
                    if password_workload()["active"] == 0: break
                    await asyncio.sleep(.01)
            self.assertEqual(password_workload(),{"active":0,"waiting":0})
        asyncio.run(case())

    def test_public_registration_policy_tracks_writer_without_io(self):
        from fastapi.testclient import TestClient
        from app import app
        client=TestClient(app)
        with patch("database.Database.get_session",side_effect=AssertionError("unexpected DB")),patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
            result=client.get("/service/version")
            self.assertEqual(result.status_code,200)
            self.assertEqual(result.headers["cache-control"],"no-store")
            self.assertEqual(result.json()["registration_policy"],{"max_characters":128,"max_utf8_bytes":72})
        with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt_sha256"):
            self.assertEqual(client.get("/service/version").json()["registration_policy"],{"max_characters":128,"max_utf8_bytes":None})
