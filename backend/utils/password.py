import asyncio
from concurrent.futures import ThreadPoolExecutor
from weakref import WeakKeyDictionary

from fastapi import HTTPException
from passlib.context import CryptContext
from settings import config

pwd_context = CryptContext(schemes=["bcrypt_sha256", "bcrypt"], deprecated="auto")


def hash_password(password: str) -> str:
    scheme = config.PASSWORD_HASH_WRITE_SCHEME
    if scheme == "bcrypt":
        # Old verifier can read this rollout phase. Never truncate new input.
        if len(password.encode("utf-8")) > 72 or "\x00" in password:
            raise HTTPException(422, detail={"error_type": "password_policy_temporarily_unavailable"})
    return pwd_context.hash(password, scheme=scheme)


def verify_password(plain_password: str, hashed_password: str | None) -> bool:
    if not hashed_password:
        pwd_context.dummy_verify()
        return False
    try:
        return pwd_context.verify(plain_password, hashed_password)
    except (ValueError, TypeError):
        return False


# Per worker: one registration lane and one login lane; at most eight waiting.
# Login capacity is reserved even during signup bursts. Cancellation
# never frees a running slot until the underlying thread really ends.
_WORKERS = 2
_WAIT_LIMITS = {'registration': 6, 'login': 2}
_executor = ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix="identity-password")
_states = WeakKeyDictionary()


class _PasswordState:
    def __init__(self):
        self.slots = {lane: asyncio.Semaphore(1) for lane in _WAIT_LIMITS}
        self.active = 0
        self.waiting = {lane: 0 for lane in _WAIT_LIMITS}


def _state():
    loop = asyncio.get_running_loop()
    if loop not in _states:
        _states[loop] = _PasswordState()
    return _states[loop]


def password_workload():
    state = _state()
    return {"active": state.active, "waiting": sum(state.waiting.values())}


def _busy():
    return HTTPException(503, detail={"error_type": "identity_busy"}, headers={"Retry-After": "2"})


async def _run_password_work(fn, *args, lane='registration'):
    state = _state()
    if state.waiting[lane] >= _WAIT_LIMITS[lane]:
        raise _busy()
    state.waiting[lane] += 1
    try:
        try:
            await asyncio.wait_for(state.slots[lane].acquire(), 2)
        except TimeoutError:
            raise _busy() from None
    finally:
        state.waiting[lane] -= 1
    state.active += 1
    try:
        work = asyncio.get_running_loop().run_in_executor(_executor, fn, *args)
    except BaseException:
        state.active -= 1
        state.slots[lane].release()
        raise

    def finished(future):
        state.active -= 1
        state.slots[lane].release()
        if not future.cancelled():
            future.exception()

    work.add_done_callback(finished)
    try:
        return await asyncio.wait_for(asyncio.shield(work), 5)
    except TimeoutError:
        raise _busy() from None


async def hash_password_async(password: str) -> str:
    return await _run_password_work(hash_password, password)


async def verify_password_async(plain_password: str, hashed_password: str | None) -> bool:
    return await _run_password_work(verify_password, plain_password, hashed_password, lane='login')
