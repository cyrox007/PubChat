"""CI-only ASGI worker harness; never used by the production entrypoint."""
import asyncio
import os
import time

from app import app
from run_server import build_server_options
from utils.password import _run_password_work, hash_password, verify_password, password_workload
import uvicorn

if os.getenv("PUBCHAT_PRODUCTION_RELOAD_INTEGRATION") != "1":
    raise RuntimeError("Only permitted in isolated reload integration")


_test_hash = hash_password('synthetic-worker-profile')


@app.get("/__ci/password-state")
async def password_state():
    return {"pid":os.getpid(),**password_workload()}


@app.get("/__ci/password-work")
async def password_work(lane: str="registration", cancel: bool=False):
    if lane not in {"registration","login"}:
        raise ValueError("invalid test lane")
    def work():
        time.sleep(1.0)
        return verify_password("synthetic-worker-profile",_test_hash) if lane=="login" else hash_password("synthetic-worker-profile")
    if cancel:
        try:
            await asyncio.wait_for(_run_password_work(work,lane=lane),0.1)
        except TimeoutError:
            return {"pid":os.getpid(),"cancelled":True,**password_workload()}
    await _run_password_work(work,lane=lane)
    return {"pid":os.getpid(),"completed":True,**password_workload()}


if __name__ == "__main__":
    uvicorn.run("tests.registration_worker_profile_app:app",**build_server_options())
