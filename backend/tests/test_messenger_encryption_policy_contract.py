import asyncio
import inspect
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import create_app
from components.message import e2ee_delivery
from components.message.encryption_policy import (
    CONVERSATION_MODES,
    ELEVATED_PLATFORM_ROLES,
    POSITIVE_REPUTATION_LABELS,
    SYSTEM_POLICIES,
    conversation_policy,
    set_conversation_mode,
    system_policy,
)
from components.message.encryption_policy_model import PrivateConversationEncryption
from views.messenger import ws_handlers, ws_routers


class MessengerEncryptionPolicyContractTests(unittest.TestCase):
    def test_system_policy_accepts_supported_modes(self):
        self.assertEqual(SYSTEM_POLICIES, {"disabled", "optional", "required"})
        self.assertEqual(CONVERSATION_MODES, {"plaintext", "e2ee"})
        for value in SYSTEM_POLICIES:
            with patch.dict(os.environ, {"MESSENGER_E2EE_POLICY": value}, clear=False):
                self.assertEqual(system_policy(), value)

    def test_system_policy_defaults_to_optional_and_rejects_invalid(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(system_policy(), "optional")
        with patch.dict(os.environ, {"MESSENGER_E2EE_POLICY": "mystery"}, clear=False):
            with self.assertRaises(RuntimeError):
                system_policy()

    def test_preference_schema_is_pair_scoped_and_only_stores_mode(self):
        columns = set(PrivateConversationEncryption.__table__.c.keys())
        self.assertEqual(
            columns,
            {"account_low_uid", "account_high_uid", "mode", "set_by_account_uid", "created_at", "updated_at"},
        )
        self.assertNotIn("ciphertext", columns)
        self.assertNotIn("private_key", columns)

    def test_optional_e2ee_is_an_earned_privilege(self):
        self.assertEqual(POSITIVE_REPUTATION_LABELS, {"established", "trusted"})
        self.assertEqual(ELEVATED_PLATFORM_ROLES, {"moderator", "admin"})
        policy_source = inspect.getsource(conversation_policy)
        setter_source = inspect.getsource(set_conversation_mode)
        self.assertIn('effective = "plaintext"', policy_source)
        self.assertIn('"can_enable_e2ee"', policy_source)
        self.assertIn('normalized == "e2ee"', setter_source)
        self.assertIn('"e2ee_privilege_required"', setter_source)
        self.assertIn("HTTP_403_FORBIDDEN", setter_source)

    def test_existing_e2ee_is_not_silently_downgraded_when_reputation_changes(self):
        source = inspect.getsource(conversation_policy)
        self.assertIn("stored in CONVERSATION_MODES", source)
        self.assertIn("effective = stored", source)

    def test_plaintext_and_e2ee_transports_are_both_server_enforced(self):
        plaintext_source = inspect.getsource(ws_routers.EncryptionPolicyWebSocket.receive_json)
        encrypted_source = inspect.getsource(e2ee_delivery.send_encrypted_message)
        self.assertIn("assert_plaintext_allowed", plaintext_source)
        self.assertIn("assert_e2ee_allowed", encrypted_source)

    def test_policy_routes_are_installed(self):
        paths = {
            (route.path, tuple(sorted(getattr(route, "methods", None) or [])))
            for route in create_app().routes
        }
        self.assertTrue(any(path == "/messenger/conversations/{peer_uid}/encryption" and "GET" in methods for path, methods in paths))
        self.assertTrue(any(path == "/messenger/conversations/{peer_uid}/encryption" and "PUT" in methods for path, methods in paths))


class TrackingSession(AsyncSession):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.closed = False

    async def close(self):
        await super().close()
        self.closed = True


class MessengerSessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_policy_session_is_closed_before_forward_or_rejection(self):
        for denied in (False, True):
            with self.subTest(denied=denied):
                sender, receiver = uuid4(), uuid4()
                frame = {"action": "send_message", "receiver_uid": str(receiver), "frontId": "f"}
                heartbeat = {"type": "heartbeat"}
                raw = MagicMock(receive_json=AsyncMock(side_effect=[frame, heartbeat]))
                proxy = ws_routers.EncryptionPolicyWebSocket(raw, sender)
                sessions = []

                async def check(db, account_uid, receiver_uid):
                    self.assertIsInstance(db, AsyncSession)
                    self.assertEqual((account_uid, receiver_uid), (sender, receiver))
                    sessions.append(db)
                    if denied:
                        raise HTTPException(409, detail={"error_type": "conversation_requires_e2ee"})

                async def send(payload):
                    self.assertTrue(sessions[0].closed)
                    self.assertEqual(payload["frontId"], "f")
                    self.assertEqual(payload["error_type"], "conversation_requires_e2ee")

                with (
                    patch.object(ws_routers.Database, "sessionmaker", return_value=async_sessionmaker(class_=TrackingSession)),
                    patch.object(ws_routers, "assert_plaintext_allowed", side_effect=check),
                    patch.object(proxy, "send_json", side_effect=send) as sent,
                ):
                    self.assertEqual(await proxy.receive_json(), heartbeat if denied else frame)
                    self.assertTrue(sessions[0].closed)
                    self.assertEqual(sent.await_count, int(denied))

    async def test_cancelled_policy_check_closes_session(self):
        frame = {"action": "send_message", "receiver_uid": str(uuid4())}
        proxy = ws_routers.EncryptionPolicyWebSocket(
            MagicMock(receive_json=AsyncMock(return_value=frame)), uuid4()
        )
        entered = asyncio.Event()
        sessions = []

        async def stall(db, *args):
            sessions.append(db)
            entered.set()
            await asyncio.Event().wait()

        with (
            patch.object(ws_routers.Database, "sessionmaker", return_value=async_sessionmaker(class_=TrackingSession)),
            patch.object(ws_routers, "assert_plaintext_allowed", side_effect=stall),
        ):
            task = asyncio.create_task(proxy.receive_json())
            await asyncio.wait_for(entered.wait(), 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(sessions[0].closed)

    async def test_push_session_is_closed_and_delivery_is_best_effort(self):
        for scenario in ("success", "failure", "cancel", "ineligible"):
            with self.subTest(scenario=scenario):
                sender, receiver = uuid4(), uuid4()
                outer = TrackingSession()
                sessions = []
                entered = asyncio.Event()
                frame = {"action": "send_message", "receiver_uid": str(receiver), "frontId": "f", "content": "hello"}
                websocket = MagicMock(send_json=AsyncMock())
                saved = {"uid": str(uuid4()), "type": "private_message", "content": "hello"}
                policy = {"web_push_eligible": scenario != "ineligible"}

                async def push(db, **kwargs):
                    sessions.append(db)
                    self.assertIsInstance(db, AsyncSession)
                    self.assertIsNot(db, outer)
                    self.assertTrue(outer.closed)
                    self.assertEqual(kwargs, {"receiver_legacy_uid": receiver, "sender_legacy_uid": sender})
                    if scenario == "failure":
                        raise RuntimeError("push unavailable")
                    if scenario == "cancel":
                        entered.set()
                        await asyncio.Event().wait()
                    await db.commit()
                    return True

                manager = MagicMock(send_to_user=AsyncMock(), send_to_specific_user=AsyncMock())
                with (
                    patch.object(ws_handlers.Database, "sessionmaker", return_value=async_sessionmaker(class_=TrackingSession)),
                    patch.object(ws_handlers, "private_manager", manager),
                    patch.object(ws_handlers, "_enforce_capability", new_callable=AsyncMock, return_value=True),
                    patch.object(ws_handlers, "_dm_allowed", new_callable=AsyncMock, return_value=True),
                    patch.object(ws_handlers.realtime_service, "claim_event", new_callable=AsyncMock, return_value=True),
                    patch.object(ws_handlers, "inspect_plaintext_write", new_callable=AsyncMock),
                    patch.object(ws_handlers.PrivateMessage, "create_private_message", new_callable=AsyncMock, return_value=saved),
                    patch.object(ws_handlers, "detect_dm_recipient_burst", new_callable=AsyncMock),
                    patch.object(ws_handlers, "get_message_notification_preferences", new_callable=AsyncMock, return_value={}),
                    patch.object(ws_handlers.realtime_service, "is_online", new_callable=AsyncMock, return_value=False),
                    patch.object(ws_handlers.active_context_service, "is_active", new_callable=AsyncMock, return_value=False),
                    patch.object(ws_handlers, "message_delivery_policy", return_value=policy),
                    patch.object(ws_handlers, "queue_messenger_web_push", side_effect=push) as queued,
                ):
                    try:
                        task = asyncio.create_task(ws_handlers.handle_send_private_message(frame, sender, outer, websocket))
                        if scenario == "cancel":
                            await asyncio.wait_for(entered.wait(), 1)
                            task.cancel()
                            with self.assertRaises(asyncio.CancelledError):
                                await task
                        else:
                            await asyncio.wait_for(task, 1)
                            self.assertEqual(manager.send_to_user.await_count, 2)
                            self.assertEqual(manager.send_to_user.await_args.args[0], receiver)
                        websocket.send_json.assert_not_awaited()
                        manager.send_to_specific_user.assert_not_awaited()
                        self.assertEqual(queued.await_count, int(scenario != "ineligible"))
                        if scenario != "ineligible":
                            self.assertTrue(outer.closed)
                            self.assertTrue(sessions[0].closed)
                    finally:
                        await outer.close()


if __name__ == "__main__":
    unittest.main()
