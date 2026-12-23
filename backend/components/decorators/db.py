import functools
from utils.logger import setup_logger
from database import Database
from fastapi import HTTPException, status

logger = setup_logger(__name__)

def get_session(func, *, lazy=False):
    @functools.wraps(func)
    async def _wrapper(*args, **kwargs):
        db_session = Database.sessionmaker()() if lazy else await Database.get_session()
        try:
            kwargs['db_session'] = db_session
            response = await func(*args, **kwargs)
            await db_session.commit()  # Явный коммит успешной операции
            return response
        except HTTPException as http_exc:
            await db_session.rollback()
            logger.warning("HTTP exception: status=%s", http_exc.status_code)
            raise http_exc
        except Exception as e:
            await db_session.rollback()
            logger.error("Database error: %s", type(e).__name__)
            if "websocket" in kwargs:
                try:
                    await kwargs["websocket"].close(code=1011, reason="Internal error")
                except Exception as ws_err:
                    logger.error("WebSocket close error: %s", type(ws_err).__name__)
            raise HTTPException(
                status_code=500,
                detail="Internal server error"
            )
        finally:
            await Database.close_session(db_session)
    return _wrapper


def get_realtime_session(func):
    """A WebSocket may live for hours; do not check out a connection on entry."""
    return get_session(func, lazy=True)


async def release_realtime_session(db_session):
    """Finish the previous frame before waiting for network input.

    AsyncSession.close returns its connection to the pool and resets the session;
    the same session object can acquire a connection for the next frame.
    """
    try:
        await db_session.commit()
    finally:
        await Database.close_session(db_session)
