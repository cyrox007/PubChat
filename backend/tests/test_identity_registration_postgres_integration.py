import asyncio
import os
import time
import threading
import unittest
from uuid import UUID, uuid4
from unittest.mock import patch
from types import SimpleNamespace
import httpx
from app import app
from components.realtime.redis_client import create_redis_client

from fastapi import HTTPException, FastAPI, Depends, Request as APIRequest
from sqlalchemy.ext.asyncio import AsyncSession
from views.identity.routers import check_handle_budget, check_registration_budget
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware
from sqlalchemy import func, select, text, update, delete
from passlib.context import CryptContext
from sqlalchemy.exc import IntegrityError, DBAPIError
from alembic.migration import MigrationContext
from alembic.operations import Operations
from starlette.requests import Request

from components.identity.model import Account, Credential, Persona, IdentitySession
from components.device.model import UserDevice
from components.identity.schemas import RegisterRequest
from components.identity.service import register_account
from components.user.model import User
from database import Database
from settings import config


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
                        session = Database.sessionmaker()()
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
                    self.assertIn((409, "handle_taken" if kind=="handle" else "registration_conflict"), results)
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

    def test_http_delayed_redis_does_not_hold_postgres(self):
        async def case():
            entered, release = asyncio.Event(), asyncio.Event()
            async def delayed(*args):
                entered.set()
                await release.wait()
                return await redis.client.eval(*args)
            pool = Database.get_engine().pool
            old = FastAPI()
            @old.get("/probe")
            async def old_order(request: APIRequest, db: AsyncSession = Depends(Database.session_generator)):
                await check_handle_budget(request)
                return {"ok": True}
            try:
                for target, path, checkedout in ((old,"/probe",1),(app,"/identity/v2/handle-availability",0)):
                    entered.clear()
                    release.clear()
                    redis = create_redis_client()
                    wrapper = SimpleNamespace(client=SimpleNamespace(eval=delayed), aclose=redis.aclose)
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=target,client=("192.0.2.99",12345)),base_url="http://test") as client:
                        with patch("views.identity.routers.create_redis_client",return_value=wrapper):
                            pending = asyncio.create_task(client.get(path,params={"handle":"probe"+uuid4().hex[:8]}))
                            try:
                                await asyncio.wait_for(entered.wait(),1)
                                self.assertEqual(pool.checkedout(),checkedout)
                                self.assertTrue(await Database.health_check())
                            finally:
                                release.set()
                                reply = await pending
                        self.assertEqual(reply.status_code,200)
                        self.assertEqual(pool.checkedout(),0)
            finally:
                await Database.dispose()
        asyncio.run(case())

    def test_populated_migration_refuses_case_collision_without_renaming(self):
        async def case():
            suffix = uuid4().hex[:12]
            async with Database.get_engine().connect() as conn:
                outer = await conn.begin()
                try:
                    # Run actual revision functions via file path (Alembic package is external).
                    import runpy
                    revision = runpy.run_path("alembic/versions/a6r0t5u55005_normalized_persona_handle.py")
                    def migrate(sync, action):
                        with Operations.context(MigrationContext.configure(sync)):
                            revision[action]()
                    await conn.run_sync(migrate, "downgrade")
                    for handle in ("collision"+suffix, ("collision"+suffix).upper()):
                        uid = uuid4()
                        await conn.execute(text("INSERT INTO accounts (uid,status,trust_level,created_at,updated_at) VALUES (:uid,'active','new',now(),now())"),{"uid":uid})
                        await conn.execute(text("INSERT INTO personas (uid,account_uid,handle,display_name,social_intent,is_primary,created_at,updated_at) VALUES (:uid,:uid,:handle,:handle,'open',true,now(),now())"),{"uid":uid,"handle":handle})
                    nested = await conn.begin_nested()
                    with self.assertRaises(IntegrityError):
                        await conn.run_sync(migrate,"upgrade")
                    await nested.rollback()
                    rows = (await conn.execute(text("SELECT handle FROM personas WHERE lower(handle)=:handle"),{"handle":"collision"+suffix})).scalars().all()
                    self.assertEqual(set(rows),{"collision"+suffix,("collision"+suffix).upper()})
                    # Synthetic duplicate removed only inside this rolled-back
                    # transaction. Run a populated successful index build.
                    await conn.execute(text("DELETE FROM personas WHERE handle=:handle"),{"handle":("collision"+suffix).upper()})
                    await conn.execute(text("""
                        WITH seeded AS (
                          INSERT INTO accounts (uid,status,trust_level,created_at,updated_at)
                          SELECT gen_random_uuid(),'active','new',now(),now() FROM generate_series(1,10000)
                          RETURNING uid
                        )
                        INSERT INTO personas (uid,account_uid,handle,display_name,social_intent,is_primary,created_at,updated_at)
                        SELECT uid,uid,'p'||substr(replace(uid::text,'-',''),1,24),'Synthetic migration fixture','open',true,now(),now()
                        FROM seeded
                    """))
                    count = (await conn.execute(text("SELECT count(*) FROM personas"))).scalar_one()
                    started=time.perf_counter()
                    await conn.run_sync(migrate,"upgrade")
                    elapsed=time.perf_counter()-started
                    modes=(await conn.execute(text("SELECT mode FROM pg_locks WHERE relation='personas'::regclass AND pid=pg_backend_pid() AND granted"))).scalars().all()
                    self.assertTrue(any(mode in {"ShareLock","ShareRowExclusiveLock","ExclusiveLock","AccessExclusiveLock"} for mode in modes),modes)
                    # An independent would-be writer cannot acquire the table
                    # lock while index creation transaction remains open.
                    async with Database.get_engine().connect() as writer:
                        with self.assertRaises(DBAPIError) as blocked:
                            await writer.execute(text("LOCK TABLE personas IN ROW EXCLUSIVE MODE NOWAIT"))
                        self.assertEqual(blocked.exception.orig.sqlstate,"55P03")
                        await writer.rollback()
                    print(f"REGISTRATION_MIGRATION_PROFILE rows={count} build_ms={elapsed*1000:.2f} writer_blocked=true locks={modes}",flush=True)
                finally:
                    await outer.rollback()
            await Database.dispose()
        asyncio.run(case())

    def test_legacy_http_registration_creates_canonical_identity_and_login(self):
        async def case():
            suffix = uuid4().hex[:12]
            handle = "old"+suffix
            email = handle+"@example.com"
            phone = "+79"+str(int(suffix,16)%10**9).zfill(9)
            password = "я"*40+"distinct"
            try:
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url="http://test") as client:
                    csrf = (await client.get("/csrf/get")).json()["csrf_token"]
                    headers={"X-CSRF-Token":csrf}
                    registered = await client.post("/users/registration",json={"username":handle,"email":email,"phone":phone,"password":password},headers=headers)
                    self.assertEqual(registered.status_code,201,registered.text)
                    self.assertEqual(registered.json()["username"],handle)
                    for path in ("/users/login","/identity/v2/login"):
                        result = await client.post(path,json={"identifier":handle,"password":password},headers=headers)
                        self.assertEqual(result.status_code,200,result.text)
                    conflict = await client.post("/identity/v2/register",json={"handle":"other"+suffix,"email":email,"password":password},headers=headers)
                    self.assertEqual(conflict.status_code,409,conflict.text)
                    self.assertEqual(conflict.json()["detail"],{"error_type":"registration_conflict"})
                    phone_login = await client.post('/identity/v2/login',json={'identifier':phone.lstrip('+'),'password':password},headers=headers)
                    self.assertEqual(phone_login.status_code,200,phone_login.text)
                    phone_conflict = await client.post("/users/registration",json={"username":"phone"+suffix,"email":"other"+email,"phone":phone.lstrip("+"),"password":password},headers=headers)
                    self.assertEqual(phone_conflict.status_code,409)
                    rejected = await client.post("/identity/v2/login",json={"identifier":handle,"password":password+"x"},headers=headers)
                    self.assertEqual(rejected.status_code,401)
                    # Verify genuine historical bcrypt hashes through both HTTP
                    # authenticators; never rehash an ambiguous legacy secret.
                    legacy_hash = CryptContext(schemes=["bcrypt"]).hash(password)
                    uid = UUID(registered.json()["user_id"])
                    async with Database.sessionmaker()() as db:
                        await db.execute(update(User).where(User.uid == uid).values(hashed_password=legacy_hash))
                        await db.execute(update(Credential).where(Credential.account_uid == uid,Credential.kind=="password").values(secret_hash=legacy_hash))
                        await db.commit()
                    for path in ("/users/login","/identity/v2/login"):
                        result = await client.post(path,json={"identifier":handle,"password":password},headers=headers)
                        self.assertEqual(result.status_code,200,result.text)
                    async with Database.sessionmaker()() as db:
                        self.assertEqual(await db.scalar(select(User.hashed_password).where(User.uid==uid)),legacy_hash)
                        self.assertEqual(await db.scalar(select(Credential.secret_hash).where(Credential.account_uid==uid,Credential.kind=="password")),legacy_hash)
            finally:
                await Database.dispose()
        with patch.object(config,'PASSWORD_HASH_WRITE_SCHEME','bcrypt_sha256'):
            asyncio.run(case())

    def test_real_redis_shared_nat_budget_and_trusted_proxy(self):
        async def case():
            import hmac, hashlib
            from settings import config
            peer = "198.51.100."+str(uuid4().int%250+1)
            redis = create_redis_client()
            async def clear(ip):
                fingerprint=hmac.new(config.CSRF_SECRET_KEY.encode(),ip.encode(),hashlib.sha256).hexdigest()[:32]
                await redis.client.delete(*(f"pubchat:identity:handle_preflight:{w}:{fingerprint}" for w in (60,3600)))
            await clear(peer)
            try:
                transport = httpx.ASGITransport(app=ProxyHeadersMiddleware(app,trusted_hosts=["127.0.0.1"]),client=(peer,12345))
                async with httpx.AsyncClient(transport=transport,base_url="http://test") as client:
                    for i in range(31):
                        result=await client.get("/identity/v2/handle-availability",params={"handle":"natprobe"+str(i)},headers={"X-Forwarded-For":"203.0.113."+str(i+1)})
                        self.assertEqual(result.status_code,200 if i<30 else 429)
                proxy = httpx.ASGITransport(app=ProxyHeadersMiddleware(app,trusted_hosts=["127.0.0.1"]),client=("127.0.0.1",12345))
                async with httpx.AsyncClient(transport=proxy,base_url="http://test") as client:
                    result=await client.get("/identity/v2/handle-availability",params={"handle":"natprobe"},headers={"X-Forwarded-For":peer})
                    self.assertEqual(result.status_code,429)
            finally:
                await clear(peer)
                await redis.aclose()
                await Database.dispose()
        asyncio.run(case())

    def test_registration_hash_wait_and_shared_signup_budget(self):
        async def case():
            peer="192.0.2.211"
            suffix=uuid4().hex[:8]
            request=Request({"type":"http","method":"POST","path":"/identity/v2/register","headers":[],"client":(peer,34567),"server":("local",80),"scheme":"http"})
            entered, release=asyncio.Event(),asyncio.Event()
            from utils.password import hash_password_async
            async def delay(value):
                entered.set()
                await release.wait()
                return await hash_password_async(value)
            try:
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,34567)),base_url="http://test") as client:
                    csrf=(await client.get("/csrf/get")).json()["csrf_token"]
                    headers={"X-CSRF-Token":csrf}
                    with patch("components.identity.service.hash_password_async",side_effect=delay):
                        task=asyncio.create_task(client.post("/identity/v2/register",json={"handle":"res"+suffix,"password":"password-123"},headers=headers))
                        try:
                            await asyncio.wait_for(entered.wait(),1)
                            self.assertEqual(Database.get_engine().pool.checkedout(),0)
                            self.assertTrue(await Database.health_check())
                        finally:
                            release.set()
                            reply=await task
                        self.assertEqual(reply.status_code,201,reply.text)
                    # Fill the same shared key up to the exact 30/min ceiling.
                    for _ in range(29): await check_registration_budget(request)
                    with patch("components.identity.service.hash_password_async",side_effect=AssertionError("unexpected hashing")):
                        for path,payload in (("/identity/v2/register",{"handle":"next"+suffix,"password":"password-123"}),
                            ("/users/registration",{"username":"old"+suffix,"password":"password-123","email":suffix+"@example.com","phone":"+79111111111"})):
                            rejected=await client.post(path,json=payload,headers=headers)
                            self.assertEqual(rejected.status_code,429,rejected.text)
                            self.assertEqual(Database.get_engine().pool.checkedout(),0)
            finally: await Database.dispose()
        asyncio.run(case())
 
    def test_rollout_phases_and_login_rechecks_credential_after_cpu_wait(self):
        async def case():
            suffix=uuid4().hex[:8]
            handle="roll"+suffix
            password="😀"*128
            other="safe-password-123"
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=("192.0.2.212",34567)),base_url="http://test") as client:
                csrf=(await client.get("/csrf/get")).json()["csrf_token"]
                headers={"X-CSRF-Token":csrf}
                try:
                    with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
                        failure=await client.post("/identity/v2/register",json={"handle":handle,"password":password},headers=headers)
                        self.assertEqual(failure.status_code,422,failure.text)
                        self.assertEqual(failure.json()["detail"]["error_type"],"password_policy_temporarily_unavailable")
                        first=await client.post("/identity/v2/register",json={"handle":"old"+suffix,"password":other},headers=headers)
                        self.assertEqual(first.status_code,201,first.text)
                    with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt_sha256"):
                        result=await client.post("/identity/v2/register",json={"handle":handle,"password":password},headers=headers)
                        self.assertEqual(result.status_code,201,result.text)
                    uid=UUID(result.json()["account"]["uid"])
                    # Rollback writer choice but not verifier availability.
                    with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
                        for login_handle,secret in ((handle,password),("old"+suffix,other)):
                            login=await client.post("/identity/v2/login",json={"identifier":login_handle,"password":secret},headers=headers)
                            self.assertEqual(login.status_code,200,login.text)
                    entered, release=asyncio.Event(),asyncio.Event()
                    from utils.password import verify_password_async
                    async def delayed(*args):
                        entered.set()
                        await release.wait()
                        return await verify_password_async(*args)
                    from utils.password import hash_password
                    replacement=hash_password(other)
                    with patch("components.identity.service.verify_password_async",side_effect=delayed):
                        pending=asyncio.create_task(client.post("/identity/v2/login",json={"identifier":handle,"password":password},headers=headers))
                        try:
                            await asyncio.wait_for(entered.wait(),1)
                            self.assertEqual(Database.get_engine().pool.checkedout(),0)
                            async with Database.sessionmaker()() as db:
                                await db.execute(update(User).where(User.uid==uid).values(hashed_password=replacement))
                                await db.execute(update(Credential).where(Credential.account_uid==uid,Credential.kind=="password").values(secret_hash=replacement))
                                await db.commit()
                        finally:
                            release.set()
                            reply=await pending
                        self.assertEqual(reply.status_code,401,reply.text)
                finally: await Database.dispose()
        asyncio.run(case())

    def test_r15_identifier_binding_changed_during_actual_password_work(self):
        async def case():
            try:
                from utils import password as password_module
                old = os.getenv("PUBCHAT_R15_EXPECT_OLD") == "1"
                suffix=uuid4().hex[:8]
                first_secret="actual-r15-password"
                for index,(legacy,kind) in enumerate((legacy,kind) for legacy in (False,True) for kind in ("handle","email","phone")):
                    peer=f"192.0.2.{220+index}"
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,34567)),base_url="http://test") as client:
                        csrf=(await client.get("/csrf/get")).json()["csrf_token"]
                        headers={"X-CSRF-Token":csrf}
                        profiles=[]
                        for owner in ("a","b"):
                            handle=f"r15{suffix}{index}{owner}"
                            email=handle+"@example.com"
                            phone="+79"+str((int(suffix,16)+index*2+int(owner=="b"))%10**9).zfill(9)
                            seed=await client.post("/users/registration",json={"username":handle,"email":email,"phone":phone,"password":first_secret if owner=="a" else "different-r15-password"},headers=headers)
                            self.assertEqual(seed.status_code,201,seed.text)
                            profiles.append((UUID(seed.json()["user_id"]),handle,email,phone))
                        (uid,handle,email,phone),(other_uid,other_handle,other_email,other_phone)=profiles
                        identifier={"handle":handle,"email":email,"phone":phone.lstrip("+")}[kind]
                        entered=asyncio.Event()
                        release=threading.Event()
                        loop=asyncio.get_running_loop()
                        real_verify=password_module.verify_password
                        def delayed_verify(*args):
                            loop.call_soon_threadsafe(entered.set)
                            if not release.wait(5):
                                raise RuntimeError("R15 barrier timeout")
                            return real_verify(*args)
                        async with Database.sessionmaker()() as db:
                            before=await db.scalar(select(func.count(UserDevice.id)).where(UserDevice.user_uid==uid))
                        path="/users/login" if legacy else "/identity/v2/login"
                        with patch("utils.password.verify_password",side_effect=delayed_verify):
                            pending=asyncio.create_task(client.post(path,json={"identifier":identifier,"password":first_secret},headers=headers))
                            try:
                                await asyncio.wait_for(entered.wait(),2)
                                self.assertEqual(Database.get_engine().pool.checkedout(),0)
                                # Independent transaction commits while the real
                                # bcrypt worker is occupied; never alter password.
                                async with Database.sessionmaker()() as mutation:
                                    if kind=="handle":
                                        await mutation.execute(update(Persona).where(Persona.account_uid==uid).values(handle=handle+"x"))
                                        await mutation.execute(update(User).where(User.uid==uid).values(username=handle+"x"))
                                        await mutation.execute(update(Persona).where(Persona.account_uid==other_uid).values(handle=handle))
                                        await mutation.execute(update(User).where(User.uid==other_uid).values(username=handle))
                                    elif kind=="email":
                                        await mutation.execute(delete(Credential).where(Credential.account_uid==uid,Credential.kind=="email"))
                                        await mutation.execute(update(User).where(User.uid==uid).values(email=None))
                                    else:
                                        replacement="+78"+phone[3:]
                                        await mutation.execute(update(Credential).where(Credential.account_uid==uid,Credential.kind=="phone").values(value_normalized=replacement))
                                        await mutation.execute(update(User).where(User.uid==uid).values(phone=replacement))
                                        await mutation.execute(update(Credential).where(Credential.account_uid==other_uid,Credential.kind=="phone").values(value_normalized=phone))
                                        await mutation.execute(update(User).where(User.uid==other_uid).values(phone=phone))
                                    await mutation.commit()
                            finally:
                                release.set()
                                reply=await pending
                        expected=200 if old else (403 if legacy else 401)
                        self.assertEqual(reply.status_code,expected,reply.text)
                        async with Database.sessionmaker()() as db:
                            after=await db.scalar(select(func.count(UserDevice.id)).where(UserDevice.user_uid==uid))
                            identities=await db.scalar(select(func.count(IdentitySession.uid)).where(IdentitySession.account_uid==uid))
                        if old:
                            self.assertEqual(reply.json()["user"]["uid"],str(uid))
                            self.assertEqual(after,before+1)
                        else:
                            self.assertNotIn("access_token",reply.json())
                            self.assertNotIn("refresh_token",reply.headers.get("set-cookie",""))
                            self.assertEqual(after,before)
                            self.assertEqual(identities,0)
                        print(f"R15_HTTP_PG mode={'baseline' if old else 'fixed'} path={path} kind={kind} status={reply.status_code} session_delta={after-before}",flush=True)
            finally:
                await Database.dispose()
        asyncio.run(case())


    def test_r20_cross_namespace_and_canonical_legacy_binding(self):
        async def case():
            from components.identity import service
            from utils import password as password_module
            old = os.getenv("PUBCHAT_R20_EXPECT_OLD") == "1"
            suffix=uuid4().hex[:8]
            password="actual-r20-password"
            # Baseline crosses two namespaces in V2, and canonical-only
            # mutations can bypass the independent legacy User projection.
            cases = [(False,"mixed"),(True,"higher"),(True,"ambiguity"),(True,"account"),(True,"password"),(True,"delete"),(False,"user_delete"),(True,"user_delete"),(False,"legacy_password")] if old else [
                (legacy, scenario) for legacy in (False,True) for scenario in
                ("handle_change","higher","ambiguity","mixed","after_resolution","password","account","registration_overlap","delete","phone_change","user_delete","legacy_password")
            ]
            try:
                for index,(legacy,scenario) in enumerate(cases):
                    peer=f"198.51.100.{20+index}"
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,34567)),base_url="http://test") as client:
                        headers={"X-CSRF-Token":(await client.get("/csrf/get")).json()["csrf_token"]}
                        profiles=[]
                        for label in ("a","b"):
                            handle=f"r20{suffix}{index}{label}"
                            phone="+79"+str((int(suffix,16)+index*2+int(label=="b"))%10**9).zfill(9)
                            seed=await client.post("/users/registration",json={"username":handle,"email":handle+"@example.com","phone":phone,"password":password if label=="a" else "different-r20-password"},headers=headers)
                            self.assertEqual(seed.status_code,201,seed.text)
                            profiles.append((UUID(seed.json()["user_id"]),handle,phone))
                        (uid,handle,phone),(other_uid,other_handle,other_phone)=profiles
                        identifier=handle if scenario in ("handle_change","delete") else phone.lstrip("+")
                        entered=asyncio.Event()
                        release=threading.Event()
                        loop=asyncio.get_running_loop()
                        real_verify=password_module.verify_password
                        def delayed_verify(*args):
                            loop.call_soon_threadsafe(entered.set)
                            if not release.wait(5):
                                raise RuntimeError("R20 bcrypt barrier timed out")
                            return real_verify(*args)
                        resolver=service._resolve_login_binding
                        resolutions=0
                        async def resolve(db,candidates):
                            nonlocal resolutions
                            resolutions+=1
                            if resolutions!=2 or scenario not in ("mixed","after_resolution"):
                                return await resolver(db,candidates)
                            original_execute=db.execute
                            triggered=False
                            async def execute(*args,**kwargs):
                                nonlocal triggered
                                result=await original_execute(*args,**kwargs)
                                if not triggered:
                                    triggered=True
                                    # Original binding remains locked: unrelated
                                    # row mutations can nevertheless commit.
                                    async with Database.sessionmaker()() as probe:
                                        with self.assertRaises(DBAPIError):
                                            await probe.scalar(select(Credential.uid).where(Credential.account_uid==uid,Credential.kind=="phone").with_for_update(nowait=True))
                                        await probe.rollback()
                                    async with Database.sessionmaker()() as mutation:
                                        mutation.add(Persona(account_uid=other_uid,handle=identifier,display_name=identifier,is_primary=False))
                                        if scenario=="mixed":
                                            await mutation.execute(delete(Credential).where(Credential.account_uid==other_uid,Credential.kind=="phone",Credential.value_normalized==identifier))
                                        await mutation.commit()
                                return result
                            with patch.object(db,"execute",side_effect=execute):
                                return await resolver(db,candidates)
                        path="/users/login" if legacy else "/identity/v2/login"
                        async with Database.sessionmaker()() as db:
                            before=await db.scalar(select(func.count(UserDevice.id)).where(UserDevice.user_uid==uid))
                        replacement=password_module.hash_password("replacement-r20-password") if scenario in ("password","legacy_password") else None
                        with patch("utils.password.verify_password",side_effect=delayed_verify), patch.object(service,"_resolve_login_binding",side_effect=resolve):
                            pending=asyncio.create_task(client.post(path,json={"identifier":identifier,"password":password},headers=headers))
                            try:
                                await asyncio.wait_for(entered.wait(),2)
                                self.assertEqual(Database.get_engine().pool.checkedout(),0)
                                async with Database.sessionmaker()() as mutation:
                                    if scenario=="handle_change":
                                        await mutation.execute(update(Persona).where(Persona.account_uid==uid).values(handle=handle+"x"))
                                        await mutation.execute(update(User).where(User.uid==uid).values(username=handle+"x"))
                                    elif scenario=="higher":
                                        mutation.add(Persona(account_uid=other_uid,handle=identifier,display_name=identifier,is_primary=False))
                                    elif scenario in ("ambiguity","mixed"):
                                        mutation.add(Credential(account_uid=other_uid,kind="phone",value_normalized=identifier))
                                    elif scenario=="password":
                                        await mutation.execute(update(Credential).where(Credential.account_uid==uid,Credential.kind=="password").values(secret_hash=replacement))
                                    elif scenario=="legacy_password":
                                        await mutation.execute(update(User).where(User.uid==uid).values(hashed_password=replacement))
                                    elif scenario=="user_delete":
                                        await mutation.execute(update(User).where(User.uid==uid).values(deleted_at=__import__("datetime").datetime.utcnow()))
                                    elif scenario=="account":
                                        await mutation.execute(update(Account).where(Account.uid==uid).values(status="locked"))
                                    elif scenario=="delete":
                                        await mutation.execute(delete(Persona).where(Persona.account_uid==uid))
                                    elif scenario=="phone_change":
                                        changed="+78"+phone[3:]
                                        await mutation.execute(update(Credential).where(Credential.account_uid==uid,Credential.kind=="phone").values(value_normalized=changed))
                                        await mutation.execute(update(User).where(User.uid==uid).values(phone=changed))
                                    await mutation.commit()
                                if scenario=="registration_overlap":
                                    # A real concurrent registration may use
                                    # a numeric public handle equal to a phone.
                                    reply=await client.post("/identity/v2/register",json={"handle":identifier,"password":"new-owner-r20-password"},headers=headers)
                                    self.assertEqual(reply.status_code,201,reply.text)
                            finally:
                                release.set()
                                reply=await pending
                        success=old or scenario=="after_resolution"
                        expected=200 if success else (403 if legacy or scenario in ("account","user_delete") else 401)
                        self.assertEqual(reply.status_code,expected,reply.text)
                        async with Database.sessionmaker()() as db:
                            after=await db.scalar(select(func.count(UserDevice.id)).where(UserDevice.user_uid==uid))
                            identities=await db.scalar(select(func.count(IdentitySession.uid)).where(IdentitySession.account_uid==uid))
                        self.assertEqual(after-before,int(success))
                        self.assertEqual(identities,int(success and not legacy))
                        if not success:
                            self.assertNotIn("access_token",reply.json())
                            self.assertNotIn("refresh_token",reply.headers.get("set-cookie",""))
                        if scenario=="user_delete" and not old:
                            preexisting=await client.post(path,json={"identifier":identifier,"password":password},headers=headers)
                            self.assertEqual(preexisting.status_code,403)
                        if scenario=="after_resolution":
                            # Overlapping request linearizes at the final
                            # snapshot; subsequent obsolete login is rejected.
                            later=await client.post(path,json={"identifier":identifier,"password":password},headers=headers)
                            self.assertIn(later.status_code,(401,403),later.text)
                        print(f"R20_HTTP_PG mode={'baseline' if old else 'fixed'} path={path} scenario={scenario} status={reply.status_code} session_delta={after-before}",flush=True)
            finally:
                await Database.dispose()
        asyncio.run(case())


    def test_r22_real_auth_http_log_capture(self):
        async def case():
            import logging
            from io import StringIO
            stream=StringIO()
            handler=logging.StreamHandler(stream)
            root=logging.getLogger()
            previous=root.level
            root.addHandler(handler)
            owned_loggers = [logger for logger in root.manager.loggerDict.values()
                             if isinstance(logger, logging.Logger) and not logger.propagate
                             and any(getattr(h, '_pubchat_owned', False) for h in logger.handlers)]
            for logger in owned_loggers:
                logger.addHandler(handler)
            root.setLevel(logging.DEBUG)
            # Do not log request/response data or intentionally print secrets.
            secrets=["SYNTHETIC_R22_PASSWORD_"+uuid4().hex,"SYNTHETIC_R22_WRONG_PASSWORD_"+uuid4().hex]
            try:
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=("203.0.113.201",34567)),base_url="https://test") as client:
                    csrf=(await client.get("/csrf/get")).json()["csrf_token"]
                    secrets.append(csrf)
                    headers={"X-CSRF-Token":csrf}
                    handle="r22"+uuid4().hex[:12]
                    reg=await client.post("/identity/v2/register",json={"handle":handle,"password":secrets[0]},headers=headers)
                    self.assertEqual(reg.status_code,201)
                    uid=UUID(reg.json()["user"]["uid"])
                    secrets.extend([reg.json()["access_token"],reg.cookies["refresh_token"]])
                    async with Database.sessionmaker()() as db:
                        secrets.append(await db.scalar(select(Credential.secret_hash).where(Credential.account_uid==uid,Credential.kind=="password")))
                    invalid=await client.post("/identity/v2/login",json={"identifier":handle,"password":secrets[1]},headers=headers)
                    self.assertEqual(invalid.status_code,401)
                    login=await client.post("/identity/v2/login",json={"identifier":handle,"password":secrets[0]},headers=headers)
                    self.assertEqual(login.status_code,200)
                    secrets.extend([login.json()["access_token"],login.cookies["refresh_token"]])
                    refresh=await client.post("/identity/v2/refresh",headers=headers)
                    self.assertEqual(refresh.status_code,200)
                    secrets.extend([refresh.json()["access_token"],refresh.cookies["refresh_token"]])
                    logout=await client.post("/identity/v2/logout",headers=headers)
                    self.assertEqual(logout.status_code,200)
                    self.assertEqual((await client.post("/identity/v2/register",json={"handle":"!"},headers=headers)).status_code,422)
                    for status_code in (429,503):
                        with patch("views.identity.routers.check_login_budget",new_callable=__import__("unittest.mock",fromlist=["AsyncMock"]).AsyncMock,side_effect=HTTPException(status_code,detail={"error_type":"synthetic"})):
                            self.assertEqual((await client.post("/identity/v2/login",json={"identifier":handle,"password":secrets[0]},headers=headers)).status_code,status_code)
                # SQLAlchemy engine/pool DEBUG cannot be enabled in the
                # capture path: bind params and result rows are sensitive.
                data=stream.getvalue()
                for secret in secrets:
                    self.assertTrue(secret and secret not in data, "synthetic auth secret was logged")
                self.assertTrue(Database.get_engine().sync_engine.hide_parameters)
                print("R22_REAL_AUTH_HTTP_LOG_PASS",flush=True)
            finally:
                for logger in owned_loggers:
                    logger.removeHandler(handler)
                root.removeHandler(handler)
                root.setLevel(previous)
                await Database.dispose()
        asyncio.run(case())


    def test_r24_projection_invariants_legacy_only_and_supported_writers(self):
        async def case():
            from components.identity.model import PrivacySettings, AccountRole
            from utils import password as password_module
            from datetime import datetime
            ctx = CryptContext(schemes=["bcrypt_sha256", "bcrypt"], deprecated="auto")
            password = "r24-valid-" + uuid4().hex[:12]
            replacement = "r24-other-" + uuid4().hex[:12]
            suffix = uuid4().hex[:8]
            legacy_uid = uuid4()
            old_handle = "r24legacy" + suffix
            old_hash = ctx.hash(password, scheme="bcrypt")

            async def session_counts(uid):
                async with Database.sessionmaker()() as db:
                    return (
                        await db.scalar(select(func.count(UserDevice.id)).where(UserDevice.user_uid == uid)),
                        await db.scalar(select(func.count(IdentitySession.uid)).where(IdentitySession.account_uid == uid)),
                    )

            async def login(client, path, handle, secret, headers, uid, expected):
                # Prevent a previous successful cookie from obscuring a new
                # rejected session; verify both projections in a separate txn.
                client.cookies.delete("refresh_token")
                before = await session_counts(uid)
                reply = await client.post(path, json={"identifier":handle,"password":secret}, headers=headers)
                self.assertEqual(reply.status_code, expected, "R24 login status")
                after = await session_counts(uid)
                if expected == 200:
                    self.assertTrue(reply.json().get("access_token"))
                    self.assertTrue(reply.cookies.get("refresh_token"))
                    self.assertEqual(reply.json()["user"]["uid"], str(uid))
                    self.assertEqual(after, (before[0]+1,before[1]+int(path.startswith("/identity/"))))
                else:
                    self.assertNotIn("access_token", reply.json())
                    self.assertNotIn("refresh_token", reply.headers.get("set-cookie",""))
                    self.assertEqual(after,before)

            async def backfill_copy():
                # Emulate only the password/identity subset of offline backfill.
                # This is not a new supported live migration entry point.
                async with Database.sessionmaker()() as db:
                    db.add(Account(uid=legacy_uid,legacy_user_uid=legacy_uid,status="active"))
                    await db.flush()
                    db.add(Persona(uid=legacy_uid,account_uid=legacy_uid,handle=old_handle,
                                   display_name=old_handle,is_primary=True))
                    db.add(Credential(account_uid=legacy_uid,kind="password",secret_hash=old_hash,is_primary=True))
                    db.add(AccountRole(account_uid=legacy_uid,role_id=1))
                    await db.flush()
                    db.add(PrivacySettings(persona_uid=legacy_uid))
                    await db.commit()

            try:
                # A legacy-only User may still exist in the current schema.
                async with Database.sessionmaker()() as db:
                    db.add(User(uid=legacy_uid,username=old_handle,hashed_password=old_hash))
                    await db.commit()
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=("198.51.100.180",34567)),
                                             base_url="http://test") as client:
                    headers={"X-CSRF-Token":(await client.get("/csrf/get")).json()["csrf_token"]}
                    await login(client,"/users/login",old_handle,password,headers,legacy_uid,200)
                    await login(client,"/identity/v2/login",old_handle,password,headers,legacy_uid,401)
                    # A backfill that commits while legacy login is computing
                    # bcrypt invalidates the previously captured legacy-only
                    # state; independent PostgreSQL transaction, real worker.
                    loop=asyncio.get_running_loop()
                    entered, release=asyncio.Event(), threading.Event()
                    real_verify=password_module.verify_password
                    def delayed_verify(*args):
                        loop.call_soon_threadsafe(entered.set)
                        if not release.wait(5):
                            raise RuntimeError("R24 migration barrier timeout")
                        return real_verify(*args)
                    client.cookies.delete("refresh_token")
                    before=await session_counts(legacy_uid)
                    with patch("utils.password.verify_password",side_effect=delayed_verify):
                        pending=asyncio.create_task(client.post("/users/login",
                            json={"identifier":old_handle,"password":password},headers=headers))
                        try:
                            await asyncio.wait_for(entered.wait(),2)
                            self.assertEqual(Database.get_engine().pool.checkedout(),0)
                            await backfill_copy()
                        finally:
                            release.set()
                            reply=await pending
                    self.assertEqual(reply.status_code,403)
                    self.assertNotIn("access_token",reply.json())
                    self.assertNotIn("refresh_token",reply.headers.get("set-cookie",""))
                    self.assertEqual(await session_counts(legacy_uid),before)
                    for path in ("/users/login","/identity/v2/login"):
                        await login(client,path,old_handle,password,headers,legacy_uid,200)
                    print("R24_LEGACY_ONLY_AND_CONCURRENT_BACKFILL_PASS",flush=True)

                # Application-supported states are produced by actual HTTP
                # registrations, not constructed by issuing unrelated hashes.
                # Verify both write schemes across both registration adapters
                # and both login adapters, then deliberately damage projections.
                for index,(legacy,scheme) in enumerate(
                        (legacy,scheme) for legacy in (False,True) for scheme in ("bcrypt","bcrypt_sha256")):
                    peer=f"198.51.100.{181+index}"
                    handle=f"r24{suffix}{index}"
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,34567)),
                                                 base_url="http://test") as client:
                        headers={"X-CSRF-Token":(await client.get("/csrf/get")).json()["csrf_token"]}
                        payload={"username" if legacy else "handle":handle,"password":password}
                        if legacy:
                            payload.update(email=handle+"@example.com",
                                           phone="+79"+str((int(suffix,16)+index)%10**9).zfill(9))
                        with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME",scheme):
                            registered=await client.post("/users/registration" if legacy else "/identity/v2/register",
                                                         json=payload,headers=headers)
                        self.assertEqual(registered.status_code,201)
                        uid=UUID(registered.json()["user_id"] if legacy else registered.json()["account"]["uid"])
                        async with Database.sessionmaker()() as db:
                            user_hash=await db.scalar(select(User.hashed_password).where(User.uid==uid))
                            credential_hash=await db.scalar(select(Credential.secret_hash).where(
                                Credential.account_uid==uid,Credential.kind=="password"))
                            self.assertTrue(user_hash == credential_hash, "registered projections must contain identical hash")
                            self.assertEqual(ctx.identify(user_hash),scheme)
                            self.assertTrue(ctx.verify(password,user_hash))
                        # Supported rollback changes the writer, never verifier.
                        with patch.object(config,"PASSWORD_HASH_WRITE_SCHEME","bcrypt"):
                            for path in ("/users/login","/identity/v2/login"):
                                await login(client,path,handle,password,headers,uid,200)
                        async with Database.sessionmaker()() as db:
                            self.assertTrue(user_hash == await db.scalar(select(User.hashed_password).where(User.uid==uid)))
                            self.assertTrue(user_hash == await db.scalar(select(Credential.secret_hash).where(
                                Credential.account_uid==uid,Credential.kind=="password")))
                        print(f"R24_WRITER_PASS adapter={'legacy' if legacy else 'v2'} scheme={scheme} rollback=dual-verifier",flush=True)

                        if index != 0:
                            continue
                        # Independently salted identical password is a valid
                        # cryptographic hash, but not a reachable dual-writer
                        # projection. Explicitly classify it as corrupt data.
                        same=ctx.hash(password,scheme="bcrypt")
                        different=ctx.hash(replacement,scheme="bcrypt_sha256")
                        self.assertTrue(same!=user_hash and ctx.verify(password,same))
                        for label,value in (("different_salt_same_password",same),("different_password",different)):
                            async with Database.sessionmaker()() as db:
                                await db.execute(update(User).where(User.uid==uid).values(hashed_password=value))
                                await db.commit()
                            for path in ("/users/login","/identity/v2/login"):
                                await login(client,path,handle,password,headers,uid,403 if path=="/users/login" else 401)
                                if label=="different_password":
                                    await login(client,path,handle,replacement,headers,uid,403 if path=="/users/login" else 401)
                            print(f"R24_CORRUPT_PROJECTION_REJECTED state={label}",flush=True)
                        async with Database.sessionmaker()() as db:
                            await db.execute(update(User).where(User.uid==uid).values(hashed_password=user_hash))
                            # Missing mapped User cannot be created through the
                            # supported data model (actual PG FK).
                            with self.assertRaises(IntegrityError) as error:
                                async with db.begin_nested():
                                    await db.execute(delete(User).where(User.uid==uid))
                            self.assertEqual(error.exception.orig.sqlstate,"23503")
                            await db.commit()
                        for kind in ("missing_password_credential","deleted_user","locked_account"):
                            async with Database.sessionmaker()() as db:
                                if kind=="missing_password_credential":
                                    await db.execute(delete(Credential).where(Credential.account_uid==uid,Credential.kind=="password"))
                                elif kind=="deleted_user":
                                    await db.execute(update(User).where(User.uid==uid).values(deleted_at=datetime.utcnow()))
                                else:
                                    await db.execute(update(Account).where(Account.uid==uid).values(status="locked"))
                                await db.commit()
                            for path in ("/users/login","/identity/v2/login"):
                                expected=403 if path=="/users/login" or kind!="missing_password_credential" else 401
                                await login(client,path,handle,password,headers,uid,expected)
                            # Restore only this deliberately synthetic fixture.
                            async with Database.sessionmaker()() as db:
                                if kind=="missing_password_credential":
                                    db.add(Credential(account_uid=uid,kind="password",secret_hash=user_hash,is_primary=True))
                                elif kind=="deleted_user":
                                    await db.execute(update(User).where(User.uid==uid).values(deleted_at=None))
                                else:
                                    await db.execute(update(Account).where(Account.uid==uid).values(status="active"))
                                await db.commit()
                            print(f"R24_CORRUPT_PROJECTION_REJECTED state={kind}",flush=True)
                        for path in ("/users/login","/identity/v2/login"):
                            await login(client,path,handle,password,headers,uid,200)
                print("R24_PROJECTION_MATRIX_PASS",flush=True)
            finally:
                await Database.dispose()
        asyncio.run(case())


    def test_r25_mixed_http_adapters_and_unrelated_integrity_error(self):
        async def case():
            from components.identity import service
            import secrets
            label="r25"+uuid4().hex[:12]
            password="synthetic-r25-password"
            phone="+79"+str(secrets.randbelow(10**9)).zfill(9)
            handles=(label,label.upper())
            try:
                barrier=asyncio.Barrier(2)
                execute=AsyncSession.execute
                async def gated(db, statement, *args, **kwargs):
                    result=await execute(db, statement, *args, **kwargs)
                    sql=str(statement)
                    if "UNION ALL" in sql and "personas.handle" in sql and "users.username" in sql:
                        await asyncio.wait_for(barrier.wait(),10)
                    return result

                async def register(legacy, handle):
                    peer="198.51.100.205" if legacy else "198.51.100.206"
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,34567)),
                                                 base_url="http://test") as client:
                        headers={"X-CSRF-Token":(await client.get("/csrf/get")).json()["csrf_token"]}
                        body={"username" if legacy else "handle":handle,"password":password}
                        if legacy:
                            body.update(email=label+"@example.com",phone=phone)
                        reply=await client.post("/users/registration" if legacy else "/identity/v2/register",json=body,headers=headers)
                        return reply.status_code
                with patch.object(AsyncSession,"execute",new=gated):
                    codes=await asyncio.gather(register(False,handles[0]),register(True,handles[1]))
                self.assertEqual(sorted(codes),[201,409])
                async with Database.sessionmaker()() as db:
                    users=(await db.execute(select(User.uid).where(func.lower(User.username)==label))).scalars().all()
                    personas=(await db.execute(select(Persona.account_uid).where(func.lower(Persona.handle)==label))).scalars().all()
                    self.assertEqual(users,personas)
                    self.assertEqual(len(users),1)
                    self.assertEqual(await db.scalar(select(func.count(Account.uid)).where(Account.uid.in_(users))),1)
                    self.assertEqual(await db.scalar(select(func.count(Credential.uid)).where(Credential.account_uid.in_(users),Credential.kind=="password")),1)
                    legacy_only="r25old"+uuid4().hex[:12]
                    db.add(User(username=legacy_only,hashed_password="synthetic-unused-hash"))
                    await db.commit()
                # A genuine historical legacy-only row is not a supported
                # concurrent writer; the preflight nevertheless blocks its
                # case variant consistently for both HTTP adapters.
                for path,key in (("/identity/v2/register","handle"),("/users/registration","username")):
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=("198.51.100.207",34567)),
                                                 base_url="http://test") as client:
                        headers={"X-CSRF-Token":(await client.get("/csrf/get")).json()["csrf_token"]}
                        payload={key:legacy_only.upper(),"password":password}
                        if key=="username":
                            payload.update(email=legacy_only+"@example.com",phone="+79"+str(secrets.randbelow(10**9)).zfill(9))
                        self.assertEqual((await client.post(path,json=payload,headers=headers)).status_code,409)
                async with Database.sessionmaker()() as db:
                    self.assertEqual(await db.scalar(select(func.count(User.uid)).where(func.lower(User.username)==legacy_only)),1)
                    self.assertEqual(await db.scalar(select(func.count(Persona.uid)).where(func.lower(Persona.handle)==legacy_only)),0)

                # Cause a real unrelated uniqueness violation inside the
                # issuing transaction, not a conflict of requested identifiers.
                requested="r25other"+uuid4().hex[:12]
                request=Request({"type":"http","method":"POST","path":"/identity/v2/register",
                    "headers":[],"client":("192.0.2.42",34567),"server":("local",80),"scheme":"http"})
                async def unrelated(db, account, request):
                    db.add(User(username=legacy_only))
                    await db.flush()
                    raise AssertionError("expected actual PG constraint")
                async with Database.sessionmaker()() as db:
                    with patch.object(service,"_issue_session",side_effect=unrelated):
                        with self.assertRaises(IntegrityError):
                            await service.register_account(db,RegisterRequest(handle=requested,password=password),request)
                async with Database.sessionmaker()() as db:
                    self.assertEqual(await db.scalar(select(func.count(User.uid)).where(User.username==requested)),0)
                    self.assertEqual(await db.scalar(select(func.count(Persona.uid)).where(Persona.handle==requested)),0)
                print("R25_6_HTTP_PG_MIXED_ADAPTERS_AND_UNRELATED_INTEGRITY_PASS",flush=True)
            finally:
                await Database.dispose()
        asyncio.run(case())
