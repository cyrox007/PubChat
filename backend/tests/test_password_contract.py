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

    def test_r21_admission_and_cancellation_boundary(self):
        from utils.password import _state
        async def case():
            state=_state()
            async def until(predicate):
                async with asyncio.timeout(2):
                    while not predicate():
                        await asyncio.sleep(.001)
            def assert_idle():
                self.assertEqual(password_workload(),{"active":0,"waiting":0})
                self.assertEqual(state.waiting,{"registration":0,"login":0})
                self.assertTrue(all(slot._value==1 for slot in state.slots.values()))
            # T21.01 cancellation before coroutine executes; no admission.
            cancelled=asyncio.create_task(_run_password_work(lambda: True))
            cancelled.cancel()
            await asyncio.gather(cancelled,return_exceptions=True)
            assert_idle()
            # T21.02/.03 deterministic cancellation while blocked and in the
            # same callback that transfers the semaphore to a waiter.
            for lane in ("registration","login"):
                for _ in range(25):
                    release=threading.Event()
                    entered=asyncio.Event()
                    loop=asyncio.get_running_loop()
                    def blocker():
                        loop.call_soon_threadsafe(entered.set)
                        if not release.wait(5): raise RuntimeError("test barrier")
                    holder=asyncio.create_task(_run_password_work(blocker,lane=lane))
                    await asyncio.wait_for(entered.wait(),2)
                    waiting=asyncio.create_task(_run_password_work(lambda: True,lane=lane))
                    await until(lambda:state.waiting[lane]==1)
                    slot=state.slots[lane]
                    original=slot.release
                    first=True
                    def boundary():
                        nonlocal first
                        original()
                        if first:
                            first=False
                            waiting.cancel()
                    with patch.object(slot,"release",side_effect=boundary):
                        release.set()
                        await holder
                        self.assertIsInstance((await asyncio.gather(waiting,return_exceptions=True))[0],asyncio.CancelledError)
                    await until(lambda: state.active==0)
                    assert_idle()
                    self.assertTrue(await _run_password_work(lambda:True,lane=lane))
            # T21.04 admission attained, cancellation requested immediately
            # before executor submits; work remains counted until completion.
            release=threading.Event()
            entered=asyncio.Event()
            loop=asyncio.get_running_loop()
            original=loop.run_in_executor
            def submit(*args):
                asyncio.current_task().cancel()
                return original(*args)
            def blocker():
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(5): raise RuntimeError("test barrier")
            with patch.object(loop,"run_in_executor",side_effect=submit):
                done=asyncio.create_task(_run_password_work(blocker))
                self.assertIsInstance((await asyncio.gather(done,return_exceptions=True))[0],asyncio.CancelledError)
            await asyncio.wait_for(entered.wait(),2)
            self.assertEqual(state.active,1)
            release.set()
            await until(lambda:state.active==0)
            assert_idle()
            # T21.08 executor rejection, T21.09 actual function exception.
            with patch.object(loop,"run_in_executor",side_effect=RuntimeError("submission rejected")):
                with self.assertRaises(RuntimeError): await _run_password_work(lambda:True)
            assert_idle()
            def fail(): raise ValueError("synthetic worker error")
            with self.assertRaises(ValueError): await _run_password_work(fail)
            await until(lambda:state.active==0)
            assert_idle()
        asyncio.run(case())

    def test_r21_timeouts_mass_cancel_and_recovery(self):
        from utils.password import _state
        async def case():
            state=_state()
            loop=asyncio.get_running_loop()
            async def until(predicate, seconds=3):
                async with asyncio.timeout(seconds):
                    while not predicate(): await asyncio.sleep(.001)
            release=threading.Event()
            def blocker():
                if not release.wait(9): raise RuntimeError("test barrier")
            holders=[asyncio.create_task(_run_password_work(blocker,lane=lane)) for lane in ("registration","login")]
            try:
                await until(lambda:state.active==2)
                # T21.06 real admission timeout, T21.07 real computation
                # deadline. Deadlined CPU work still owns its lane.
                with self.assertRaises(HTTPException) as timed:
                    await _run_password_work(lambda:True,lane="registration")
                self.assertEqual(timed.exception.status_code,503)
                for holder in holders:
                    with self.assertRaises(HTTPException) as timed: await holder
                    self.assertEqual(timed.exception.status_code,503)
                self.assertEqual(state.active,2)
                # T21.10/.11 mass cancellations and both quotas while both
                # real threads remain occupied; no counter drift.
                for _ in range(20):
                    waiting=[asyncio.create_task(_run_password_work(lambda:True,lane=lane))
                        for lane,n in (("registration",6),("login",2)) for _ in range(n)]
                    await until(lambda:state.waiting=={"registration":6,"login":2})
                    for lane in ("registration","login"):
                        with self.assertRaises(HTTPException) as busy:
                            await _run_password_work(lambda:True,lane=lane)
                        self.assertEqual(busy.exception.status_code,503)
                    for task in waiting: task.cancel()
                    results=await asyncio.gather(*waiting,return_exceptions=True)
                    self.assertTrue(all(isinstance(x,asyncio.CancelledError) for x in results))
                    self.assertEqual(state.waiting,{"registration":0,"login":0})
                    self.assertEqual(state.active,2)
            finally: release.set()
            await until(lambda:state.active==0)
            self.assertEqual(password_workload(),{"active":0,"waiting":0})
            self.assertTrue(all(slot._value==1 for slot in state.slots.values()))
            self.assertEqual(await asyncio.gather(*[_run_password_work(lambda:True,lane=lane)
                for lane in ("registration","login")]),[True,True])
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
