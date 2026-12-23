"""Same-runner registration resource profile; run with CI PostgreSQL/Redis only."""
import asyncio
import json
import os
import socket
import time
from uuid import UUID, uuid4

import httpx
import uvicorn
import websockets

from app import app
from components.realtime import realtime_service
from components.room.model import Room
from components.user.model import User
from components.identity.model import Account
from components.space.model import SpaceMembership
from database import Database
from settings import config
from utils import password as passwords
from components.identity import service as identity


def stats(values):
    ordered = sorted(values)
    def percentile(p):
        return round(ordered[min(len(ordered)-1, int((len(ordered)-1)*p))]*1000, 2) if ordered else None
    return {"n":len(ordered),"p50_ms":percentile(.5),"p95_ms":percentile(.95),"p99_ms":percentile(.99),"max_ms":percentile(1)}


async def main():
    if not os.environ.get("PUBCHAT_REGISTRATION_PROFILE") == "1" or config.DB_NAME != "chat_ci":
        raise RuntimeError("Run only on isolated CI database")
    sock = socket.socket()
    sock.bind(("127.0.0.1",0))
    sock.listen()
    port=sock.getsockname()[1]
    server=uvicorn.Server(uvicorn.Config(app,log_level="warning",access_log=False,lifespan="on"))
    server_task=asyncio.create_task(server.serve(sockets=[sock]))
    while not server.started:
        if server_task.done(): await server_task
        await asyncio.sleep(.01)
    suffix=uuid4().hex[:8]
    password="synthetic-profile-password"
    pool=Database.get_engine().pool
    hash_samples=[]
    hash_pool=[]
    def measured(fn):
        def wrap(*args):
            started=time.perf_counter()
            hash_pool.append(pool.checkedout())
            try: return fn(*args)
            finally: hash_samples.append(time.perf_counter()-started)
        return wrap
    if hasattr(identity,"hash_password"):
        identity.hash_password=measured(identity.hash_password)
    else:
        passwords.hash_password=measured(passwords.hash_password)

    async def api_for(peer):
        # Both reviewed SHAs now have real Redis budgets. Disjoint synthetic
        # IPs give each measured run an equivalent fresh budget without
        # deleting counters or disabling admission on the shared CI Redis.
        if os.environ.get("PROFILE_MODE") == "after":
            if peer.startswith("192.0.2."):
                peer = "192.0.2." + str(int(peer.rsplit(".", 1)[1]) + 10)
            elif peer.startswith("198.18."):
                peer = peer.replace("198.18.", "198.19.", 1)
        client=httpx.AsyncClient(transport=httpx.ASGITransport(app=app,client=(peer,12345)),base_url="http://test",timeout=60)
        csrf=(await client.get("/csrf/get")).json()["csrf_token"]
        return client,{"X-CSRF-Token":csrf}

    client,headers=await api_for("192.0.2.2")
    sockets=[]
    try:
        seed_handle="seed"+suffix
        response=await client.post("/identity/v2/register",json={"handle":seed_handle,"password":password},headers=headers)
        assert response.status_code==201,response.text
        account_uid=UUID(response.json()["account"]["uid"])
        room_uid=uuid4()
        peer_uid=uuid4()
        async with Database.sessionmaker()() as db:
            db.add(User(uid=peer_uid,username="peer"+suffix))
            await db.flush()
            db.add(Account(uid=peer_uid,legacy_user_uid=peer_uid))
            db.add(Room(uid=room_uid,name="registration profile",owner_uid=account_uid,is_active=True))
            await db.flush()
            db.add(SpaceMembership(room_uid=room_uid,account_uid=account_uid))
            await db.commit()
        for target in ("room","messenger"):
            ticket,_=await realtime_service.issue_ticket(account_uid,target,room_uid if target=="room" else None)
            path=f"rooms/{room_uid}" if target=="room" else "messenger"
            ws=await websockets.connect(f"ws://127.0.0.1:{port}/ws/v2/{path}",ping_interval=None)
            sockets.append(ws)
            await ws.send(json.dumps({"type":"auth","ticket":ticket}))
            while True:
                ready=json.loads(await asyncio.wait_for(ws.recv(),10))
                if ready.get("type")=="realtime_ready": break

        aggregates={}
        for n, trial in ((n, trial) for n in (1,5,10,25,50) for trial in range(5 if n in (25,50) else 3)):
            stop=asyncio.Event()
            latency={"ready":[],"http":[],"auth":[],"space_ws":[],"messenger_ws":[],"event_loop":[],"registration":[],"registration_success":[],"registration_503":[],"space_message":[],"messenger_read":[]}
            errors={}
            pool_peak=active_peak=waiting_peak=0
            status_counts={}
            hash_samples.clear()
            hash_pool.clear()
            def record(name,status):
                if status:
                    errors[name]=errors.get(name,0)+1
            async def monitor():
                nonlocal pool_peak,active_peak,waiting_peak
                while not stop.is_set():
                    started=time.perf_counter()
                    await asyncio.sleep(.01)
                    latency["event_loop"].append(max(0,time.perf_counter()-started-.01))
                    pool_peak=max(pool_peak,pool.checkedout())
                    state=passwords.password_workload() if hasattr(passwords,"password_workload") else {"active":0,"waiting":0}
                    active_peak=max(active_peak,state["active"])
                    waiting_peak=max(waiting_peak,state["waiting"])
            async def http_probe(name,path):
                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}",timeout=60) as probe:
                    while not stop.is_set():
                        started=time.perf_counter()
                        try:
                            result=await probe.get(path)
                            record(name,result.status_code!=200)
                        except Exception: record(name,True)
                        latency[name].append(time.perf_counter()-started)
                        await asyncio.sleep(.03)
            async def ws_probe(name,ws):
                while not stop.is_set():
                    started=time.perf_counter()
                    try:
                        pong=await ws.ping()
                        await asyncio.wait_for(pong,30)
                    except Exception: record(name,True)
                    latency[name].append(time.perf_counter()-started)
                    await asyncio.sleep(.03)
            async def app_ws_probe(name,ws,payload,predicate):
                started=time.perf_counter()
                try:
                    await ws.send(json.dumps(payload))
                    async def receive():
                        while True:
                            frame=json.loads(await ws.recv())
                            if predicate(frame): return
                    await asyncio.wait_for(receive(),30)
                except Exception: record(name,True)
                latency[name].append(time.perf_counter()-started)

            async def login_probe():
                started=time.perf_counter()
                response=await client.post("/identity/v2/login",json={"identifier":seed_handle,"password":password},headers=headers)
                record("auth_"+str(response.status_code),response.status_code!=200)
                latency["auth"].append(time.perf_counter()-started)
            async def registration(i):
                peer=f"198.18.{n}.{i+1}"
                cli,head=await api_for(peer)
                try:
                    started=time.perf_counter()
                    response=await cli.post("/identity/v2/register",json={"handle":f"load{suffix}{n}_{trial}_{i}","password":password},headers=head)
                    elapsed=time.perf_counter()-started
                    latency["registration"].append(elapsed)
                    if response.status_code==201: latency["registration_success"].append(elapsed)
                    elif response.status_code==503: latency["registration_503"].append(elapsed)
                    status_counts[str(response.status_code)]=status_counts.get(str(response.status_code),0)+1
                finally: await cli.aclose()
            probes=[asyncio.create_task(monitor()),asyncio.create_task(http_probe("ready","/health/ready")),asyncio.create_task(http_probe("http","/service/version")),asyncio.create_task(ws_probe("space_ws",sockets[0])),asyncio.create_task(ws_probe("messenger_ws",sockets[1]))]
            try:
                await asyncio.sleep(.05)
                front_id=str(uuid4())
                request_id=str(uuid4())
                await asyncio.gather(
                    *(registration(i) for i in range(n)),
                    login_probe(),
                    app_ws_probe("space_message",sockets[0],{"type":"message","content_type":"text","content":"Synthetic registration profile","frontId":front_id},lambda f:f.get("type")=="message" and f.get("frontId")==front_id),
                    app_ws_probe("messenger_read",sockets[1],{"action":"get_conversation","other_user_uid":str(peer_uid),"request_id":request_id},lambda f:f.get("type")=="conversation" and f.get("request_id")==request_id),
                )
            finally:
                stop.set()
                await asyncio.gather(*probes)
            report={"mode":os.environ.get("PROFILE_MODE"),"n":n,"trial":trial,"status":status_counts,"errors":errors,"latency":{k:stats(v) for k,v in latency.items()},"pool_peak":max([pool_peak,*hash_pool]),"pool_at_hash_peak":max(hash_pool,default=0),"hash":stats(hash_samples),"active_peak":active_peak if hasattr(passwords,"password_workload") else int(bool(hash_samples)),"waiting_peak":waiting_peak if hasattr(passwords,"password_workload") else None}
            print("REGISTRATION_PROFILE "+json.dumps(report),flush=True)
            assert all(code in {"201","503"} for code in status_counts),report
            if os.environ.get("PROFILE_MODE")=="after":
                assert not errors,report
                assert active_peak<=2 and waiting_peak<=8,report
                assert len(latency["event_loop"])>0,report
            entry=aggregates.setdefault(n,{"latency":{key:[] for key in latency},"status":{},"errors":{},
                "trials":0,"pool_peak":0,"active_peak":0,"waiting_peak":0})
            entry["trials"]+=1
            for key,values in latency.items(): entry["latency"][key].extend(values)
            for key,value in status_counts.items(): entry["status"][key]=entry["status"].get(key,0)+value
            for key,value in errors.items(): entry["errors"][key]=entry["errors"].get(key,0)+value
            for key in ("pool_peak","active_peak","waiting_peak"):
                entry[key]=max(entry[key],report[key] or 0)
        for n,entry in aggregates.items():
            entry["latency"]={key:stats(values) for key,values in entry["latency"].items()}
            print("R25_REGISTRATION_AGGREGATE "+json.dumps({"mode":os.environ.get("PROFILE_MODE"),"n":n,**entry}),flush=True)
        # Paired private-identifier timing on the same runner. The existing
        # address is genuine synthetic registered data; no real delivery.
        email=f"existing-{suffix}@example.com"
        timing_client,timing_headers=await api_for("192.0.2.3")
        try:
            seed=await timing_client.post("/identity/v2/register",json={"handle":"email"+suffix,"password":password,"email":email},headers=timing_headers)
            assert seed.status_code==201,seed.text
            for legacy in (False,True):
                private_samples={"existing":[],"new":[]}
                outcomes={}
                path="/users/registration" if legacy else "/identity/v2/register"
                for i in range(5):
                    for existing in ((True,False) if i%2==0 else (False,True)):
                        kind="existing" if existing else "new"
                        label=f"pair{suffix}{int(legacy)}{i}{int(existing)}"
                        payload={"username" if legacy else "handle":label,"password":password,
                                 "email":email if existing else label+"@example.com"}
                        if legacy:
                            payload["phone"]="+79"+str((int(suffix,16)+i*2+int(existing))%10**9).zfill(9)
                        started=time.perf_counter()
                        response=await timing_client.post(path,json=payload,headers=timing_headers)
                        private_samples[kind].append(time.perf_counter()-started)
                        assert response.status_code==(409 if existing else 201),response.text
                        # Only record shape/status; never print session tokens.
                        outcomes[kind]={"http":response.status_code,"keys":sorted(response.json().keys())}
                        if existing:
                            assert email not in response.text and "email_taken" not in response.text,response.text
                            if not legacy: assert response.json()["detail"]=={"error_type":"registration_conflict"}
                print("REGISTRATION_PRIVATE_TIMING "+json.dumps({"mode":os.environ.get("PROFILE_MODE"),"route":path,"n_per_class":5,"timing":{k:stats(v) for k,v in private_samples.items()},"outcomes":outcomes}),flush=True)
        finally: await timing_client.aclose()
    finally:
        for ws in sockets: await ws.close()
        await client.aclose()
        server.should_exit=True
        await server_task
        await Database.dispose()

if __name__=="__main__":
    asyncio.run(main())
