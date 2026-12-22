import asyncio
import os
import unittest
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import func, select
from starlette.requests import Request

from components.identity.model import Account, Credential, Persona
from components.identity.schemas import RegisterRequest
from components.identity.service import register_account
from components.user.model import User
from database import Database


@unittest.skipUnless(os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1", "PostgreSQL integration environment is not enabled")
class RegistrationPostgresIntegrationTests(unittest.TestCase):
    def test_concurrent_duplicate_handle_case_variants_and_email(self):
        async def case():
            suffix = uuid4().hex[:12]
            request = Request({
                "type": "http", "method": "POST", "path": "/identity/v2/register",
                "headers": [], "client": ("192.0.2.42", 34567),
                "server": ("pubchat.local", 80), "scheme": "http",
            })
            try:
                for kind in ("handle", "email"):
                    base = "race" + kind + suffix
                    email = f"{base}@example.com" if kind == "email" else None
                    first = RegisterRequest(handle=base, password="synthetic-password", email=email)
                    second = RegisterRequest(handle=base.upper() if kind == "handle" else base + "2",
                                             password="synthetic-password", email=email)
                    barrier = asyncio.Barrier(2)
                    async def register(payload):
                        session = await Database.get_session()
                        real_execute = session.execute
                        count = 0
                        async def execute(*args, **kwargs):
                            nonlocal count
                            result = await real_execute(*args, **kwargs)
                            count += 1
                            # Both requests have read a free value before either inserts.
                            if count == (2 if email else 1):
                                await asyncio.wait_for(barrier.wait(), 10)
                            return result
                        session.execute = execute
                        try:
                            account, _ = await register_account(session, payload, request)
                            return (201, str(account.uid))
                        except HTTPException as error:
                            return (error.status_code, error.detail["error_type"])
                        finally:
                            await session.close()

                    results = await asyncio.wait_for(asyncio.gather(register(first), register(second)), 40)
                    self.assertEqual(sorted(code for code, _ in results), [201, 409], results)
                    self.assertIn((409, kind + "_taken"), results)
                    session = await Database.get_session()
                    try:
                        handles = [first.handle.casefold(), second.handle.casefold()]
                        personas = (await session.execute(select(Persona).where(func.lower(Persona.handle).in_(handles)))).scalars().all()
                        users = (await session.execute(select(User).where(func.lower(User.username).in_(handles)))).scalars().all()
                        self.assertEqual(len(personas), 1)
                        self.assertEqual(len(users), 1)
                        self.assertEqual(str(personas[0].account_uid), str(users[0].uid))
                        self.assertIsNotNone(await session.get(Account, users[0].uid))
                        if email:
                            self.assertEqual(await session.scalar(select(func.count(Credential.uid)).where(Credential.kind == "email", Credential.value_normalized == email)), 1)
                    finally:
                        await session.close()
            finally:
                await Database.dispose()
        asyncio.run(case())
