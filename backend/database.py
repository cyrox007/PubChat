import asyncio
import logging
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker
from sqlalchemy.exc import InterfaceError, OperationalError
from sqlalchemy import text
from typing import AsyncGenerator

from utils.logger import setup_logger, safe_exception
from settings import config

logger = setup_logger(__name__)


class Database:
    _engine = None
    _async_session_maker = None

    @classmethod
    def get_engine(cls):
        if cls._engine is None:
            # DEBUG SQL result rows may expose credentials even with echo=False.
            logging.getLogger('sqlalchemy.engine').setLevel(logging.WARNING)
            logging.getLogger('sqlalchemy.pool').setLevel(logging.WARNING)
            cls._engine = create_async_engine(
                config.database_url(async_mode=True),
                pool_size=config.DB_POOL_SIZE,
                max_overflow=config.DB_POOL_MAX_OVERFLOW,
                pool_timeout=config.DB_POOL_TIMEOUT_SECONDS,
                pool_pre_ping=True,
                pool_recycle=300,
                echo=False,
                hide_parameters=True,
            )
            logger.info("Database engine initialized")
        return cls._engine

    @classmethod
    def sessionmaker(cls):
        if cls._async_session_maker is None:
            cls._async_session_maker = async_sessionmaker(
                bind=cls.get_engine(),
                expire_on_commit=False,
                autoflush=False,
                class_=AsyncSession,
            )
        return cls._async_session_maker

    @staticmethod
    async def close_session(session: AsyncSession) -> None:
        """Finish closing even if the caller is cancelled during cleanup."""
        close_task = asyncio.create_task(session.close())
        cancellation = None
        while True:
            try:
                await asyncio.shield(close_task)
                break
            except asyncio.CancelledError as exc:
                if close_task.cancelled():
                    raise
                cancellation = exc
            except Exception:
                if cancellation is None:
                    raise
                safe_exception(logger, "Database session cleanup failed during cancellation")
                break
        if cancellation is not None:
            raise cancellation

    @classmethod
    async def get_session(cls) -> AsyncSession:
        """Return a connected async session for legacy decorators and services."""
        session = cls.sessionmaker()()
        try:
            await session.execute(text("SELECT 1"))
            return session
        except BaseException as exc:
            try:
                await cls.close_session(session)
            except Exception:
                safe_exception(logger, "Database session cleanup failed after acquisition error")
            if isinstance(exc, (InterfaceError, OperationalError)):
                safe_exception(logger, "Database connection error")
            raise

    @classmethod
    async def session_generator(cls) -> AsyncGenerator[AsyncSession, None]:
        """FastAPI dependency for code that uses Depends."""
        session = await cls.get_session()
        try:
            yield session
        finally:
            await cls.close_session(session)

    @classmethod
    async def health_check(cls) -> bool:
        session = None
        try:
            session = await cls.get_session()
            await session.execute(text("SELECT 1"))
            return True
        except Exception as exc:
            safe_exception(logger, "Health check failed")
            return False
        finally:
            if session is not None:
                await cls.close_session(session)

    @classmethod
    async def dispose(cls):
        if cls._engine:
            await cls._engine.dispose()
            cls._engine = None
            cls._async_session_maker = None

    Base = declarative_base()
