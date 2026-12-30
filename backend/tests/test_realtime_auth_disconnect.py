import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from starlette.websockets import WebSocketDisconnect

from components.decorators.db import get_realtime_session, release_realtime_session
from database import Database
from socket_manager.manager import ConnectionManager
from views.messenger import ws_handlers
from views.realtime import ws_auth
from views.rooms import ws_handlers as room_ws


def _socket():
    return SimpleNamespace(
        accept=AsyncMock(),
        receive_json=AsyncMock(return_value={"type": "auth", "ticket": "t" * 32}),
        send_json=AsyncMock(),
        close=AsyncMock(),
        state=SimpleNamespace(),
    )


class RealtimeAuthDisconnectTests(unittest.IsolatedAsyncioTestCase):
    async def test_disconnect_while_sending_ready_is_not_an_asgi_failure(self):
        websocket = _socket()
        websocket.send_json.side_effect = WebSocketDisconnect(1006)
        session = AsyncMock()
        with (
            patch.object(ws_auth.realtime_service, "consume_ticket", new_callable=AsyncMock,
                         return_value={"account_uid": str(uuid4())}),
            patch.object(ws_auth.Database, "get_session", new_callable=AsyncMock, return_value=session),
            patch.object(ws_auth, "active_account_access_restriction",
                         new_callable=AsyncMock, return_value=None),
        ):
            self.assertIsNone(await ws_auth.authenticate_websocket(websocket, "room", uuid4()))
            session.close.assert_awaited_once()

    async def test_slow_redis_ticket_cannot_leave_socket_authenticating(self):
        websocket = _socket()

        async def stalled_ticket(**kwargs):
            await asyncio.sleep(10)

        with (
            patch.object(ws_auth.realtime_service, "consume_ticket", side_effect=stalled_ticket),
            patch.object(ws_auth.config, "REALTIME_AUTH_TIMEOUT_SECONDS", 0.01),
        ):
            self.assertIsNone(await ws_auth.authenticate_websocket(websocket, "messenger"))
        self.assertEqual(websocket.close.await_args.kwargs["code"], 1013)

    async def test_slow_db_validation_returns_connection_and_closes_socket(self):
        websocket = _socket()
        session = AsyncMock()

        async def stalled_db(*args, **kwargs):
            await asyncio.sleep(10)

        with (
            patch.object(ws_auth.realtime_service, "consume_ticket", new_callable=AsyncMock,
                         return_value={"account_uid": str(uuid4())}),
            patch.object(ws_auth.Database, "get_session", new_callable=AsyncMock, return_value=session),
            patch.object(ws_auth, "active_account_access_restriction", side_effect=stalled_db),
            patch.object(ws_auth.config, "REALTIME_AUTH_TIMEOUT_SECONDS", 0.01),
        ):
            self.assertIsNone(await ws_auth.authenticate_websocket(websocket, "messenger"))
        self.assertEqual(websocket.close.await_args.kwargs["code"], 1013)
        session.close.assert_awaited_once()

    async def test_redis_failure_is_transient_not_an_unhandled_ws_error(self):
        websocket = _socket()
        with patch.object(
            ws_auth.realtime_service, "consume_ticket",
            new_callable=AsyncMock, side_effect=ConnectionError("redis down"),
        ):
            self.assertIsNone(await ws_auth.authenticate_websocket(websocket, "messenger"))
        self.assertEqual(websocket.close.await_args.kwargs["code"], 1013)

    async def test_realtime_ready_frame_has_a_send_deadline(self):
        websocket = _socket()

        async def stalled_send(*args, **kwargs):
            await asyncio.sleep(10)

        websocket.send_json.side_effect = stalled_send
        session = AsyncMock()
        with (
            patch.object(ws_auth.realtime_service, "consume_ticket", new_callable=AsyncMock,
                         return_value={"account_uid": str(uuid4())}),
            patch.object(ws_auth.Database, "get_session", new_callable=AsyncMock, return_value=session),
            patch.object(ws_auth, "active_account_access_restriction",
                         new_callable=AsyncMock, return_value=None),
            patch.object(ws_auth.config, "REALTIME_SEND_TIMEOUT_SECONDS", 0.01),
        ):
            self.assertIsNone(await ws_auth.authenticate_websocket(websocket, "messenger"))
        self.assertEqual(websocket.close.await_args.kwargs["code"], 1013)
        session.close.assert_awaited_once()

class MessengerLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_partial_registration_cleanup(self):
        for failure in ("redis", "db", "cancel", "disconnect", "context", "unregister"):
            with self.subTest(failure=failure):
                with patch.object(ws_handlers.realtime_service, "register_callback"):
                    manager = ConnectionManager()
                websocket = MagicMock(close=AsyncMock(), send_json=AsyncMock())
                user_uid = uuid4()
                presence = {}
                pumps = []

                async def register(**record):
                    presence[record["connection_id"]] = record
                    pumps.append(manager.outbound_pumps[websocket]._task)
                    if failure == "redis":
                        raise ConnectionError("redis registration failed")

                async def unregister(connection_id):
                    if failure == "unregister":
                        raise ConnectionError("redis unavailable")
                    return presence.pop(connection_id, None)

                async def update(*args):
                    if failure == "db":
                        raise RuntimeError("database unavailable")
                    if failure == "cancel":
                        asyncio.current_task().cancel()
                        await asyncio.sleep(0)

                async def receive(*args):
                    if failure == "context":
                        manager.active_dialogs[websocket] = uuid4()
                    raise WebSocketDisconnect(1000)

                with (
                    patch.object(ws_handlers, "private_manager", manager),
                    patch.object(ws_handlers.realtime_service, "register_connection", side_effect=register),
                    patch.object(ws_handlers.realtime_service, "unregister_connection", side_effect=unregister) as removed,
                    patch.object(ws_handlers.realtime_service, "is_online", return_value=False),
                    patch.object(ws_handlers.realtime_service, "publish_status", new_callable=AsyncMock),
                    patch.object(ws_handlers.User, "update_last_online", side_effect=update),
                    patch.object(ws_handlers, "handle_private_messages", side_effect=receive),
                    patch.object(
                        ws_handlers.active_context_service, "clear_messenger",
                        new_callable=AsyncMock,
                        side_effect=ConnectionError("context cleanup failed") if failure == "context" else None,
                    ),
                ):
                    task = asyncio.create_task(
                        ws_handlers.handle_messenger_connection.__wrapped__(
                            websocket, {"user_uid": str(user_uid)}, AsyncMock()
                        )
                    )
                    if failure == "cancel":
                        with self.assertRaises(asyncio.CancelledError):
                            await task
                    else:
                        await task

                self.assertEqual(manager.user_connections, {})
                self.assertEqual(manager.connection_ids, {})
                self.assertEqual(manager.active_dialogs, {})
                self.assertEqual(manager.outbound_pumps, {})
                self.assertEqual(len(pumps), 1)
                self.assertTrue(pumps[0].done())
                removed.assert_awaited_once()
                if failure != "unregister":
                    self.assertEqual(presence, {})

class DatabaseCancellationTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancelled_checkout_closes_session(self):
        entered = asyncio.Event()

        async def execute(*args):
            entered.set()
            await asyncio.Event().wait()

        session = AsyncMock()
        session.execute.side_effect = execute
        with patch.object(Database, "sessionmaker", return_value=lambda: session):
            task = asyncio.create_task(Database.get_session())
            await asyncio.wait_for(entered.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        session.close.assert_awaited_once()

    async def test_unexpected_checkout_failure_closes_session(self):
        session = AsyncMock()
        session.execute.side_effect = RuntimeError("checkout failed")
        with patch.object(Database, "sessionmaker", return_value=lambda: session):
            with self.assertRaisesRegex(RuntimeError, "checkout failed"):
                await Database.get_session()
        session.close.assert_awaited_once()

    async def test_repeated_cancel_waits_for_cleanup(self):
        entered, closing, finish = asyncio.Event(), asyncio.Event(), asyncio.Event()
        session = AsyncMock()

        async def close():
            closing.set()
            await finish.wait()

        session.close.side_effect = close

        @get_realtime_session
        async def handler(db_session):
            entered.set()
            await asyncio.Event().wait()

        with patch.object(Database, "sessionmaker", return_value=lambda: session):
            task = asyncio.create_task(handler())
            try:
                await asyncio.wait_for(entered.wait(), 1)
                task.cancel()
                await asyncio.wait_for(closing.wait(), 1)
                task.cancel()
                await asyncio.sleep(0)
                self.assertFalse(task.done())
            finally:
                finish.set()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 1)
        session.close.assert_awaited_once()
        session.commit.assert_not_awaited()

    async def test_cancelled_frame_commit_closes_session(self):
        entered = asyncio.Event()
        session = AsyncMock()

        async def commit():
            entered.set()
            await asyncio.Event().wait()

        session.commit.side_effect = commit
        task = asyncio.create_task(release_realtime_session(session))
        await asyncio.wait_for(entered.wait(), 1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        session.close.assert_awaited_once()

    async def test_successful_checkout_transfers_ownership(self):
        session = AsyncMock()
        with patch.object(Database, "sessionmaker", return_value=lambda: session):
            self.assertIs(await Database.get_session(), session)
        session.close.assert_not_awaited()

class RealtimeInitializationDeadlineTests(unittest.IsolatedAsyncioTestCase):
    async def test_stalled_initialization_releases_resources(self):
        for surface, stage in (
            ("space", "redis"), ("space", "db"), ("space", "send"),
            ("messenger", "redis"), ("messenger", "db"),
        ):
            with self.subTest(surface=surface, stage=stage):
                with patch.object(ws_handlers.realtime_service, "register_callback"):
                    manager = ConnectionManager()
                websocket = MagicMock(close=AsyncMock(), send_json=AsyncMock())
                user_uid, room_uid = uuid4(), uuid4()
                user = {"user_uid": str(user_uid)}
                db = AsyncMock()
                pumps, presence = [], {}
                cancelled = asyncio.Event()

                async def stall(*args, **kwargs):
                    try:
                        await asyncio.Event().wait()
                    finally:
                        cancelled.set()

                async def register(**record):
                    presence[record["connection_id"]] = record
                    pumps.append(manager.outbound_pumps[websocket]._task)
                    if stage == "redis":
                        await stall()

                async def unregister(connection_id):
                    return presence.pop(connection_id, None)

                async def update(*args):
                    if stage == "db":
                        await stall()

                if stage == "send":
                    websocket.send_json.side_effect = stall

                with (
                    patch.object(ws_handlers.config, "REALTIME_INIT_TIMEOUT_SECONDS", 0.15),
                    patch.object(ws_handlers.config, "REALTIME_SEND_TIMEOUT_SECONDS", 0.1),
                    patch.object(ws_handlers, "private_manager", manager),
                    patch.object(room_ws, "manager", manager),
                    patch.object(ws_handlers.realtime_service, "register_connection", side_effect=register),
                    patch.object(ws_handlers.realtime_service, "unregister_connection", side_effect=unregister),
                    patch.object(ws_handlers.realtime_service, "is_online", return_value=False),
                    patch.object(ws_handlers.realtime_service, "publish_status", new_callable=AsyncMock),
                    patch.object(manager, "broadcast_user_list", new_callable=AsyncMock),
                    patch.object(ws_handlers.User, "update_last_online", side_effect=update),
                    patch.object(room_ws.RoomBan, "is_user_banned", return_value=False),
                    patch.object(room_ws.Room, "get_room_by_uid", return_value=SimpleNamespace(is_active=True)),
                    patch.object(room_ws.Penalty, "get_active_mute", return_value=None),
                    patch.object(room_ws.Room, "get_room_with_details", return_value={"name": "room"}),
                    patch.object(room_ws.Message, "get_last_messages", return_value=[]),
                    patch.object(room_ws, "process_incoming_messages", new_callable=AsyncMock) as space_loop,
                    patch.object(ws_handlers, "handle_private_messages", new_callable=AsyncMock) as dm_loop,
                ):
                    if surface == "space":
                        handler = room_ws.handle_websocket_connection.__wrapped__(
                            websocket, room_uid, user, db
                        )
                    else:
                        handler = ws_handlers.handle_messenger_connection.__wrapped__(
                            websocket, user, db
                        )
                    await asyncio.wait_for(handler, 1)
                    space_loop.assert_not_awaited()
                    dm_loop.assert_not_awaited()

                self.assertTrue(cancelled.is_set())
                self.assertFalse(any(
                    call.args[0]["type"] == "realtime_ready"
                    for call in websocket.send_json.await_args_list
                ))
                websocket.close.assert_awaited_once_with(
                    code=1013, reason="Realtime initialization timed out"
                )
                db.close.assert_awaited()
                self.assertEqual(manager.room_connections, {})
                self.assertEqual(manager.user_connections, {})
                self.assertEqual(manager.connection_ids, {})
                self.assertEqual(manager.outbound_pumps, {})
                self.assertEqual(presence, {})
                self.assertEqual(len(pumps), 1)
                self.assertTrue(pumps[0].done())

    async def test_healthy_message_loop_outlives_initialization_budget(self):
        for surface in ("space", "messenger"):
            with self.subTest(surface=surface):
                websocket, db = MagicMock(close=AsyncMock(), send_json=AsyncMock()), AsyncMock()
                user = {"user_uid": str(uuid4())}
                manager = MagicMock(disconnect=AsyncMock())

                async def receive(*args):
                    await asyncio.sleep(0.06)
                    raise WebSocketDisconnect(1000)

                with (
                    patch.object(ws_handlers.config, "REALTIME_INIT_TIMEOUT_SECONDS", 0.02),
                    patch.object(ws_handlers, "private_manager", manager),
                    patch.object(room_ws, "manager", manager),
                    patch.object(room_ws, "initialize_websocket", return_value=True),
                    patch.object(ws_handlers, "initialize_messenger_connection", return_value=None),
                    patch.object(room_ws, "process_incoming_messages", side_effect=receive),
                    patch.object(ws_handlers, "handle_private_messages", side_effect=receive),
                    patch.object(ws_handlers, "_clear_active_dialog_context", new_callable=AsyncMock),
                ):
                    if surface == "space":
                        handler = room_ws.handle_websocket_connection.__wrapped__(
                            websocket, uuid4(), user, db
                        )
                    else:
                        handler = ws_handlers.handle_messenger_connection.__wrapped__(
                            websocket, user, db
                        )
                    await asyncio.wait_for(handler, 1)

                websocket.close.assert_not_awaited()
                manager.disconnect.assert_awaited_once()

class RealtimeReadinessTests(unittest.IsolatedAsyncioTestCase):
    async def test_authentication_can_defer_ready(self):
        websocket = _socket()
        session = AsyncMock()
        uid = str(uuid4())
        with (
            patch.object(ws_auth.realtime_service, "consume_ticket", return_value={"account_uid": uid}),
            patch.object(ws_auth.Database, "get_session", return_value=session),
            patch.object(ws_auth, "active_account_access_restriction", return_value=None),
        ):
            user = await ws_auth.authenticate_websocket(websocket, "messenger", defer_ready=True)
        self.assertEqual(user["user_uid"], uid)
        session.close.assert_awaited_once()
        websocket.send_json.assert_not_awaited()

    async def test_ready_after_initial_data_and_session_release(self):
        for surface in ("space", "messenger"):
            with self.subTest(surface=surface):
                db = AsyncMock()
                entered, proceed = asyncio.Event(), asyncio.Event()
                events = []
                user_uid, room_uid = uuid4(), uuid4()

                async def update(*args):
                    entered.set()
                    await proceed.wait()

                async def send(frame):
                    if frame["type"] == "realtime_ready":
                        db.close.assert_awaited()
                    events.append(frame["type"])

                async def receive(*args):
                    events.append("receive")
                    raise WebSocketDisconnect(1000)

                websocket = MagicMock(send_json=AsyncMock(side_effect=send), close=AsyncMock())
                manager = MagicMock(
                    connect_to_room=AsyncMock(), connect_to_messenger=AsyncMock(),
                    update_user_activity=AsyncMock(side_effect=update), disconnect=AsyncMock(),
                )
                with (
                    patch.object(ws_handlers.config, "REALTIME_INIT_TIMEOUT_SECONDS", 2),
                    patch.object(room_ws, "manager", manager),
                    patch.object(ws_handlers, "private_manager", manager),
                    patch.object(room_ws.RoomBan, "is_user_banned", return_value=False),
                    patch.object(room_ws.Room, "get_room_by_uid", return_value=SimpleNamespace(is_active=True)),
                    patch.object(room_ws.Penalty, "get_active_mute", return_value=None),
                    patch.object(room_ws.Room, "get_room_with_details", return_value={"name": "room"}),
                    patch.object(room_ws.Message, "get_last_messages", return_value=[]),
                    patch.object(ws_handlers.User, "update_last_online", side_effect=update),
                    patch.object(room_ws, "process_incoming_messages", side_effect=receive),
                    patch.object(ws_handlers, "handle_private_messages", side_effect=receive),
                    patch.object(ws_handlers, "_clear_active_dialog_context", new_callable=AsyncMock),
                ):
                    user = {"user_uid": str(user_uid)}
                    if surface == "space":
                        handler = room_ws.handle_websocket_connection.__wrapped__(websocket, room_uid, user, db)
                    else:
                        handler = ws_handlers.handle_messenger_connection.__wrapped__(websocket, user, db)
                    task = asyncio.create_task(handler)
                    try:
                        await asyncio.wait_for(entered.wait(), 1)
                        self.assertNotIn("realtime_ready", events)
                    finally:
                        proceed.set()
                        await asyncio.wait_for(task, 3)

                expected = ["room_info", "initial_data"] if surface == "space" else []
                self.assertEqual(events, expected + ["realtime_ready", "receive"])
                manager.disconnect.assert_awaited_once()
                websocket.close.assert_not_awaited()

    async def test_failed_ready_does_not_enter_receive_loop(self):
        for surface in ("space", "messenger"):
            with self.subTest(surface=surface):
                async def stall(*args):
                    await asyncio.Event().wait()

                websocket = MagicMock(send_json=AsyncMock(side_effect=stall), close=AsyncMock())
                manager = MagicMock(disconnect=AsyncMock())
                db = AsyncMock()
                user = {"user_uid": str(uuid4())}
                with (
                    patch.object(ws_handlers.config, "REALTIME_INIT_TIMEOUT_SECONDS", 2),
                    patch.object(ws_handlers.config, "REALTIME_SEND_TIMEOUT_SECONDS", 0.1),
                    patch.object(room_ws, "manager", manager),
                    patch.object(ws_handlers, "private_manager", manager),
                    patch.object(room_ws, "initialize_websocket", return_value=True),
                    patch.object(ws_handlers, "initialize_messenger_connection", return_value=None),
                    patch.object(ws_handlers, "_clear_active_dialog_context", new_callable=AsyncMock),
                    patch.object(room_ws, "process_incoming_messages", new_callable=AsyncMock) as space_loop,
                    patch.object(ws_handlers, "handle_private_messages", new_callable=AsyncMock) as dm_loop,
                ):
                    if surface == "space":
                        handler = room_ws.handle_websocket_connection.__wrapped__(websocket, uuid4(), user, db)
                    else:
                        handler = ws_handlers.handle_messenger_connection.__wrapped__(websocket, user, db)
                    await asyncio.wait_for(handler, 2)
                    space_loop.assert_not_awaited()
                    dm_loop.assert_not_awaited()
                websocket.close.assert_awaited_once_with(code=1013, reason="Realtime temporarily unavailable")
                manager.disconnect.assert_awaited_once()

    async def test_disappeared_space_never_becomes_ready(self):
        websocket = MagicMock(send_json=AsyncMock(), close=AsyncMock())
        db = AsyncMock()
        manager = MagicMock(connect_to_room=AsyncMock(), update_user_activity=AsyncMock(), disconnect=AsyncMock())
        with (
            patch.object(room_ws.config, "REALTIME_INIT_TIMEOUT_SECONDS", 2),
            patch.object(room_ws, "manager", manager),
            patch.object(room_ws.RoomBan, "is_user_banned", return_value=False),
            patch.object(room_ws.Room, "get_room_by_uid", return_value=SimpleNamespace(is_active=True)),
            patch.object(room_ws.Penalty, "get_active_mute", return_value=None),
            patch.object(room_ws.Room, "get_room_with_details", return_value=None),
            patch.object(room_ws, "process_incoming_messages", new_callable=AsyncMock) as receive,
        ):
            await room_ws.handle_websocket_connection.__wrapped__(
                websocket, uuid4(), {"user_uid": str(uuid4())}, db
            )
            receive.assert_not_awaited()
        websocket.send_json.assert_not_awaited()
        websocket.close.assert_awaited_once_with(code=1008, reason="Space not found")
        manager.disconnect.assert_awaited_once()
