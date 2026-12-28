"""Isolated CI-only app extension for real transport diagnostics."""
import os

import uvicorn
from fastapi import Header, WebSocket
from sqlalchemy import text

from app import app
from components.realtime.redis_client import create_redis_client
from database import Database
from run_server import build_server_options

if os.getenv("PUBCHAT_R23_TRANSPORT_INTEGRATION") != "1" or os.getenv("DB_NAME") != "chat_ci":
    raise RuntimeError("Only permitted on the isolated CI database")


@app.get("/__ci/r23/pid")
async def pid():
    return {"pid": os.getpid()}


@app.get("/__ci/r23/failure/{kind}")
async def failure(kind: str, x_r23_probe: str = Header()):
    if kind == "postgres":
        async with Database.sessionmaker()() as db:
            # Real PostgreSQL conversion failure contains the input value in
            # driver exception text. The value is not part of SQL source.
            await db.execute(text("SELECT CAST(:value AS integer)"), {"value": x_r23_probe})
    elif kind == "redis":
        handle = create_redis_client()
        try:
            # An unknown command produces a real Redis error quoting the command.
            await handle.client.execute_command(x_r23_probe)
        finally:
            await handle.aclose()
    elif kind == "nested":
        try:
            raise ValueError(x_r23_probe)
        except ValueError as exc:
            raise RuntimeError(x_r23_probe) from exc
    raise RuntimeError(x_r23_probe)


@app.websocket("/__ci/r23/ws-failure")
async def ws_failure(ws: WebSocket):
    await ws.accept()
    secret = await ws.receive_text()
    # Real unhandled ASGI WS error must not leak nested exception or payload.
    try:
        raise ValueError(secret)
    except ValueError as exc:
        raise RuntimeError(secret) from exc


if __name__ == "__main__":
    uvicorn.run("tests.r23_transport_probe_app:app", **build_server_options())
