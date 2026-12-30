"""Real PostgreSQL regression for an async reply to a different room member."""
import asyncio
import os
import unittest
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, PropertyMock, patch
from uuid import UUID, uuid4

from sqlalchemy import delete, select, update

from components.message.model import Message
from components.message.actions import soft_delete_message
from components.identity.model import Account, AccountRelationship
from components.space.model import SpaceMembership
from components.notification.model import (
    ExternalDeliveryLedger, MessageNotificationPreference, NativePushDevice,
    NativePushDeliveryReceipt, UserNotification, WebPushSubscription,
)
from components.notification import native_push, web_push, space_reply_delivery
from components.realtime.service import realtime_service
from components.model_registry import ensure_models_registered
from components.room.model import Room, RoomBan
from components.user.model import User
from database import Database


@asynccontextmanager
async def reply_fixture(channel=None, target_count=2):
    """Only synthetic rows on the isolated CI PostgreSQL database."""
    ensure_models_registered()
    writer, peer, other = (uuid4() for _ in range(3))
    writer_account, peer_account, other_account = (uuid4() for _ in range(3))
    room, foreign_room, parent, other_parent, foreign_parent, reply = (uuid4() for _ in range(6))
    ids = SimpleNamespace(writer=writer, peer=peer, other=other, writer_account=writer_account,
                          peer_account=peer_account, other_account=other_account, room=room,
                          foreign_room=foreign_room, parent=parent, other_parent=other_parent,
                          foreign_parent=foreign_parent, reply=reply)
    users = [writer, peer, other]
    accounts = [writer_account, peer_account, other_account]
    rooms = [room, foreign_room]
    async with Database.sessionmaker()() as db:
        db.add_all([User(uid=uid, username=f"fixture-{uid.hex[:20]}") for uid in users])
        await db.flush()
        db.add_all([Account(uid=account, legacy_user_uid=user, status="active", trust_level="new")
                    for account, user in zip(accounts, users)])
        db.add_all([Room(uid=uid, name="Synthetic reply room", owner_uid=peer, is_active=True) for uid in rooms])
        await db.flush()
        db.add_all([SpaceMembership(room_uid=room, account_uid=account, status="active") for account in accounts])
        db.add_all([
            Message(uid=parent, room_uid=room, author_uid=peer, content_type="text", text="fixture"),
            Message(uid=other_parent, room_uid=room, author_uid=other, content_type="text", text="fixture"),
            Message(uid=foreign_parent, room_uid=foreign_room, author_uid=peer, content_type="text", text="fixture"),
        ])
        await db.flush()
        db.add(Message(uid=reply, room_uid=room, author_uid=writer, content_type="text",
                       text="fixture", reply_to_uid=parent))
        if channel:
            db.add(MessageNotificationPreference(account_uid=peer_account,
                native_push_space=channel == "native_push", web_push_space=channel == "web_push"))
            for i in range(target_count):
                if channel == "native_push":
                    db.add(NativePushDevice(account_uid=peer_account, installation_uid=uuid4(),
                        platform="android", provider="fcm", token=f"synthetic-{uuid4()}",
                        token_hash=uuid4().hex * 2))
                else:
                    db.add(WebPushSubscription(account_uid=peer_account,
                        endpoint=f"https://push.invalid/{uuid4()}", endpoint_hash=uuid4().hex * 2,
                        p256dh="synthetic", auth="synthetic"))
        await db.commit()
    try:
        yield ids
    finally:
        async with Database.sessionmaker()() as db:
            await db.execute(delete(ExternalDeliveryLedger).where(ExternalDeliveryLedger.account_uid.in_(accounts)))
            await db.execute(delete(UserNotification).where(UserNotification.account_uid.in_(accounts)))
            await db.execute(delete(Message).where(Message.room_uid.in_(rooms)))
            await db.execute(delete(Room).where(Room.uid.in_(rooms)))
            await db.execute(delete(Account).where(Account.uid.in_(accounts)))
            await db.execute(delete(User).where(User.uid.in_(users)))
            await db.commit()
        await Database.dispose()


async def queue_fixture(ids, parent_uid=None, message_uid=None):
    async with Database.sessionmaker()() as db:
        with patch.object(space_reply_delivery.private_manager, "send_to_user", new_callable=AsyncMock):
            return await space_reply_delivery.queue_space_reply(
                db, room_uid=ids.room, sender_legacy_uid=ids.writer,
                formatted_message={"uid": str(message_uid or ids.reply),
                                   "reply_to": {"uid": str(parent_uid or ids.parent)}},
            )


async def change_fixture(model, predicate, **values):
    async with Database.sessionmaker()() as db:
        await db.execute(update(model).where(predicate).values(**values))
        await db.commit()


@unittest.skipUnless(
    os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1",
    "PostgreSQL integration environment is not enabled",
)
class SpaceReplyPostgresIntegrationTests(unittest.TestCase):
    def test_quoted_peer_author_is_loaded_without_async_lazy_io(self):
        async def scenario():
            ensure_models_registered()
            writer_uid, peer_uid, room_uid = uuid4(), uuid4(), uuid4()
            writer_name = f"reply-writer-{writer_uid.hex[:10]}"
            peer_name = f"reply-peer-{peer_uid.hex[:10]}"
            async with Database.sessionmaker()() as db:
                db.add_all([
                    User(uid=writer_uid, username=writer_name),
                    User(uid=peer_uid, username=peer_name),
                ])
                await db.flush()
                db.add(Room(uid=room_uid, name="Reply author SQL regression",
                            owner_uid=peer_uid, is_active=True))
                await db.commit()

            try:
                # Two fresh sessions deliberately do not preload the quoted
                # peer's ORM User into the reply author's identity map.
                async with Database.sessionmaker()() as db:
                    source = await Message.create_message(db, {
                        "room_uid": str(room_uid), "sender_uid": str(peer_uid),
                        "content": "Quoted from a different user", "content_type": "text",
                    })
                async with Database.sessionmaker()() as db:
                    response = await Message.create_message(db, {
                        "room_uid": str(room_uid), "sender_uid": str(writer_uid),
                        "content": "Reply should survive", "content_type": "text",
                        "reply_to_uid": source["uid"],
                    })
                    self.assertEqual(response["reply_to"]["uid"], source["uid"])
                    self.assertEqual(response["reply_to"]["sender"]["name"], peer_name)
                    self.assertEqual(response["sender"]["username"], writer_name)
                async with Database.sessionmaker()() as db:
                    recent = await Message.get_last_messages(db, room_uid, limit=5)
                    self.assertTrue(any(
                        item["uid"] == response["uid"] and
                        item["reply_to"]["sender"]["name"] == peer_name
                        for item in recent
                    ))
            finally:
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(Message).where(Message.room_uid == room_uid))
                    await db.execute(delete(Room).where(Room.uid == room_uid))
                    await db.execute(delete(User).where(User.uid.in_([writer_uid, peer_uid])))
                    await db.commit()
                await Database.dispose()

        asyncio.run(scenario())


    def test_reply_queue_and_claim_revalidate_canonical_live_parent_and_recipient(self):
        async def scenario():
            async with reply_fixture() as ids:
                # A forged formatted parent is not authority: the persisted
                # reply references the original peer, not this other member.
                self.assertIsNone(await queue_fixture(ids, parent_uid=ids.other_parent))
                # Preserve the old cross-room/self rejection contract on real rows.
                for invalid_parent in (ids.foreign_parent, ids.reply):
                    await change_fixture(Message, Message.uid == ids.reply, reply_to_uid=invalid_parent)
                    self.assertIsNone(await queue_fixture(ids, parent_uid=invalid_parent))
                await change_fixture(Message, Message.uid == ids.reply, reply_to_uid=ids.parent)
                self.assertEqual(await queue_fixture(ids), ids.peer_account)
                self.assertEqual(await queue_fixture(ids), ids.peer_account)  # idempotent
                async with Database.sessionmaker()() as db:
                    rows = (await db.execute(select(UserNotification).where(
                        UserNotification.account_uid.in_([ids.peer_account, ids.other_account])
                    ))).scalars().all()
                    self.assertEqual(len(rows), 1)
                    notice_uid = rows[0].uid
                aggregate = f"space-reply:{notice_uid}"

                async def claim(account=ids.peer_account, exact_web_link=False):
                    async with Database.sessionmaker()() as db:
                        return await space_reply_delivery.space_reply_claim_payload(db, aggregate, account, exact_web_link=exact_web_link)

                self.assertEqual(await claim(), space_reply_delivery.space_reply_push_payload(ids.room))
                self.assertEqual(await claim(exact_web_link=True), space_reply_delivery.space_reply_push_payload(ids.room, web_notification_uid=notice_uid))
                self.assertIsNone(await claim(ids.other_account, exact_web_link=True))
                self.assertIsNone(await claim(ids.other_account))
                for invalid_parent in (ids.other_parent, ids.foreign_parent):
                    await change_fixture(Message, Message.uid == ids.reply, reply_to_uid=invalid_parent)
                    self.assertIsNone(await claim())
                await change_fixture(Message, Message.uid == ids.reply, reply_to_uid=ids.parent)
                await change_fixture(Account, Account.uid == ids.peer_account, deleted_at=datetime.utcnow())
                self.assertIsNone(await claim())
                await change_fixture(Account, Account.uid == ids.peer_account, deleted_at=None)
                await change_fixture(UserNotification, UserNotification.uid == notice_uid, read_at=datetime.utcnow())
                self.assertIsNone(await claim())
                await change_fixture(UserNotification, UserNotification.uid == notice_uid, read_at=None)
                await change_fixture(SpaceMembership, SpaceMembership.account_uid == ids.peer_account, status="left")
                self.assertIsNone(await claim())
                await change_fixture(SpaceMembership, SpaceMembership.account_uid == ids.peer_account, status="active")
                await change_fixture(Room, Room.uid == ids.room, is_active=False)
                self.assertIsNone(await claim())
                await change_fixture(Room, Room.uid == ids.room, is_active=True)
                for blocker, blocked in ((ids.peer_account, ids.writer_account), (ids.writer_account, ids.peer_account)):
                    async with Database.sessionmaker()() as db:
                        db.add(AccountRelationship(from_account_uid=blocker,
                            to_account_uid=blocked, relation_type="block"))
                        await db.commit()
                    self.assertIsNone(await claim())
                    async with Database.sessionmaker()() as db:
                        await db.execute(delete(AccountRelationship).where(
                            AccountRelationship.from_account_uid == blocker,
                            AccountRelationship.to_account_uid == blocked,
                        ))
                        await db.commit()
                self.assertIsNotNone(await claim())
                # Actual soft deletion retains the row and reply relationship.
                async with Database.sessionmaker()() as db:
                    await soft_delete_message(db, "room", ids.reply, ids.writer)
                self.assertIsNone(await claim())
                self.assertIsNone(await queue_fixture(ids))
                await change_fixture(Message, Message.uid == ids.reply, content_type="text", text="fixture", media_metadata=None)
                async with Database.sessionmaker()() as db:
                    await soft_delete_message(db, "room", ids.parent, ids.peer)
                self.assertIsNone(await claim())
                self.assertIsNone(await queue_fixture(ids))
                # New reply to a deleted parent must not create even an inbox event.
                new_reply = uuid4()
                async with Database.sessionmaker()() as db:
                    db.add(Message(uid=new_reply, room_uid=ids.room, author_uid=ids.writer,
                        content_type="image", text="fixture", reply_to_uid=ids.parent))
                    await db.commit()
                self.assertIsNone(await queue_fixture(ids, message_uid=new_reply))
                async with Database.sessionmaker()() as db:
                    rows = (await db.execute(select(UserNotification.uid).where(
                        UserNotification.account_uid == ids.peer_account))).scalars().all()
                    self.assertEqual(rows, [notice_uid])
                print("SPACE_REPLY_LIVE_POSTGRES_PASS", flush=True)
        asyncio.run(scenario())

    def test_exact_reply_resolution_is_recipient_owned_and_rechecks_live_acl(self):
        import httpx
        from app import app
        from utils.jwt import create_access_token

        async def scenario():
            async with reply_fixture() as ids:
                await change_fixture(Message, Message.uid == ids.reply,
                    text="Exact old reply", created_at=datetime.utcnow() - timedelta(days=1),
                    media_metadata={"reply_to": {"content": "stale quote must not leak"}})
                await change_fixture(Message, Message.uid == ids.parent, text="Current parent")
                async with Database.sessionmaker()() as db:
                    db.add_all([Message(room_uid=ids.room, author_uid=ids.other, content_type="text",
                        text=f"unrelated recent {n}") for n in range(25)])
                    await db.commit()
                    latest = await Message.get_last_messages(db, ids.room, limit=20)
                    self.assertNotIn(str(ids.reply), [item["uid"] for item in latest])
                self.assertEqual(await queue_fixture(ids), ids.peer_account)
                async with Database.sessionmaker()() as db:
                    notice_uid = (await db.execute(select(UserNotification.uid).where(
                        UserNotification.account_uid == ids.peer_account,
                        UserNotification.dedupe_key == f"reply:{ids.reply}",
                    ))).scalar_one()
                headers = lambda uid: {"Authorization": "Bearer " + create_access_token({"user_uid": str(uid)})}
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", trust_env=False) as client:
                    async def read(account=ids.peer_account, room=ids.room, notice=notice_uid):
                        return await client.get(f"/notifications/v1/{notice}/space-reply",
                            params={"room_uid": str(room)}, headers=headers(account))
                    async def unavailable(**kwargs):
                        response = await read(**kwargs)
                        self.assertEqual(response.status_code, 404, response.text)
                        self.assertEqual(response.headers["cache-control"], "no-store")
                        self.assertEqual(response.json(), {"detail": {"error_type": "space_reply_unavailable"}})
                    response = await read()
                    self.assertEqual(response.status_code, 200, response.text)
                    self.assertEqual(response.headers["cache-control"], "no-store")
                    self.assertEqual(set(response.json()), {"status", "message"})
                    message = response.json()["message"]
                    self.assertEqual(message["uid"], str(ids.reply))
                    self.assertEqual(message["room_uid"], str(ids.room))
                    self.assertEqual(message["content"], "Exact old reply")
                    self.assertEqual(message["reply_to"]["uid"], str(ids.parent))
                    self.assertEqual(message["reply_to"]["content"], "Current parent")
                    self.assertNotIn("stale quote", response.text)
                    self.assertNotIn("unrelated recent", response.text)
                    async with Database.sessionmaker()() as db:
                        self.assertIsNone((await db.get(UserNotification, notice_uid)).read_at)
                        self.assertIsNone((await db.execute(select(ExternalDeliveryLedger.uid).where(
                            ExternalDeliveryLedger.account_uid == ids.peer_account))).scalar_one_or_none())
                    await change_fixture(UserNotification, UserNotification.uid == notice_uid, read_at=datetime.utcnow())
                    self.assertEqual((await read()).status_code, 200)  # read is not expired
                    await unavailable(account=ids.other_account)  # another active member
                    await unavailable(account=ids.writer_account)
                    await unavailable(room=ids.foreign_room)
                    await unavailable(notice=uuid4())
                    await change_fixture(UserNotification, UserNotification.uid == notice_uid, kind="friend_birthday")
                    await unavailable()
                    await change_fixture(UserNotification, UserNotification.uid == notice_uid, kind="space_reply")
                    await change_fixture(SpaceMembership, SpaceMembership.account_uid == ids.peer_account, status="left")
                    await unavailable()
                    await change_fixture(SpaceMembership, SpaceMembership.account_uid == ids.peer_account, status="active")
                    async with Database.sessionmaker()() as db:
                        db.add(RoomBan(room_uid=ids.room, user_uid=ids.peer, banned_by_uid=ids.writer, is_active=True))
                        await db.commit()
                    try:
                        await unavailable()
                        await change_fixture(RoomBan, RoomBan.room_uid == ids.room, expires_at=datetime.utcnow()-timedelta(seconds=1))
                        self.assertEqual((await read()).status_code, 200)
                    finally:
                        async with Database.sessionmaker()() as db:
                            await db.execute(delete(RoomBan).where(RoomBan.room_uid == ids.room))
                            await db.commit()
                    await change_fixture(Room, Room.uid == ids.room, is_active=False)
                    await unavailable()
                    await change_fixture(Room, Room.uid == ids.room, is_active=True)
                    for blocker, blocked in ((ids.peer_account, ids.writer_account), (ids.writer_account, ids.peer_account)):
                        async with Database.sessionmaker()() as db:
                            db.add(AccountRelationship(from_account_uid=blocker, to_account_uid=blocked, relation_type="block"))
                            await db.commit()
                        await unavailable()
                        async with Database.sessionmaker()() as db:
                            await db.execute(delete(AccountRelationship).where(AccountRelationship.from_account_uid == blocker,
                                AccountRelationship.to_account_uid == blocked))
                            await db.commit()
                    await change_fixture(Message, Message.uid == ids.reply, reply_to_uid=ids.foreign_parent)
                    await unavailable()
                    await change_fixture(Message, Message.uid == ids.reply, reply_to_uid=ids.parent, content_type="deleted")
                    await unavailable()
                    await change_fixture(Message, Message.uid == ids.reply, content_type="text")
                    await change_fixture(Message, Message.uid == ids.parent, content_type="deleted")
                    await unavailable()
                    await change_fixture(Message, Message.uid == ids.parent, content_type="text")
                    self.assertEqual((await read()).status_code, 200)
                    async with Database.sessionmaker()() as db:
                        await db.execute(delete(UserNotification).where(UserNotification.uid == notice_uid))
                        await db.commit()
                    await unavailable()  # purged/stale notification
                print("SPACE_REPLY_EXACT_HTTP_ACL_PASS", flush=True)
        asyncio.run(scenario())


    def test_workers_revalidate_between_targets_without_retrying_cancelled_space_reply(self):
        async def scenario():
            for channel in ("native_push", "web_push"):
                modes = ["before", "after_success", "after_retryable", "after_read", "last_retryable",
                         "last_live_retryable", "last_opt_out", "partial_success"]
                if channel == "native_push":
                    modes.append("before_with_receipt")
                else:
                    modes.extend(["last_unexpected", "partial_unexpected"])
                for mode in modes:
                    with self.subTest(channel=channel, mode=mode):
                        async with reply_fixture(channel, target_count=1 if mode.startswith("last_") else 2) as ids:
                            self.assertEqual(await queue_fixture(ids), ids.peer_account)
                            async with Database.sessionmaker()() as db:
                                ledger = (await db.execute(select(ExternalDeliveryLedger).where(
                                    ExternalDeliveryLedger.account_uid == ids.peer_account,
                                    ExternalDeliveryLedger.channel == channel,
                                ))).scalar_one()
                                ledger_uid = ledger.uid
                                notice_uid = UUID(ledger.aggregate_key.split(":", 1)[1])
                                # Deterministic isolated claim ordering; no provider credentials.
                                ledger.next_attempt_at = datetime(2000, 1, 1)
                                prior_device_uid = None
                                if mode == "before_with_receipt":
                                    prior_device_uid = (await db.execute(select(NativePushDevice.uid).where(
                                        NativePushDevice.account_uid == ids.peer_account).limit(1))).scalar_one()
                                    db.add(NativePushDeliveryReceipt(ledger_uid=ledger_uid, device_uid=prior_device_uid,
                                        status="delivered", provider_message_id="prior-synthetic-receipt"))
                                await db.commit()
                            if mode.startswith("before"):
                                async with Database.sessionmaker()() as db:
                                    await soft_delete_message(db, "room", ids.parent, ids.peer)
                            calls = []
                            error_class = native_push.NativePushProviderError if channel == "native_push" else web_push.WebPushProviderError

                            async def deliver(target, payload):
                                calls.append(target.uid)
                                self.assertEqual(payload, space_reply_delivery.space_reply_push_payload(ids.room,
                                    web_notification_uid=notice_uid if channel == "web_push" else None))
                                # The live-retry control must retain existing backoff;
                                # the partial cases preserve the first success.
                                if mode == "last_live_retryable":
                                    raise error_class("synthetic_retryable", retryable=True)
                                if mode.startswith("partial_") and len(calls) == 1:
                                    return "synthetic-provider-receipt"
                                # Commit from another independent session while the
                                # synthetic provider operation is in progress. No HTTP IO.
                                async with Database.sessionmaker()() as db:
                                    if mode == "last_opt_out":
                                        field = "native_push_space" if channel == "native_push" else "web_push_space"
                                        await db.execute(update(MessageNotificationPreference).where(
                                            MessageNotificationPreference.account_uid == ids.peer_account).values(**{field: False}))
                                        await db.commit()
                                    elif mode == "after_read":
                                        await db.execute(update(UserNotification).where(
                                            UserNotification.account_uid == ids.peer_account).values(read_at=datetime.utcnow()))
                                        await db.commit()
                                    else:
                                        await soft_delete_message(db, "room", ids.reply, ids.writer)
                                if mode in {"after_retryable", "last_retryable", "last_opt_out", "partial_success"}:
                                    raise error_class("synthetic_retryable", retryable=True)
                                if mode in {"last_unexpected", "partial_unexpected"}:
                                    raise RuntimeError("synthetic_worker_error")
                                return "synthetic-provider-receipt"

                            provider = SimpleNamespace(configured=True, send=AsyncMock(side_effect=deliver))
                            worker = (native_push.run_native_push_worker if channel == "native_push"
                                      else web_push.run_web_push_delivery_worker)
                            with patch.object(type(realtime_service), "distributed", new_callable=PropertyMock, return_value=True), \
                                 patch.object(native_push, "queue_native_push_for_unread", new_callable=AsyncMock, return_value=(0, 0)):
                                stats = await worker(Database.sessionmaker(), provider=provider, max_deliveries=1)
                            delivered = mode in {"after_success", "after_read", "before_with_receipt", "partial_success", "partial_unexpected"}
                            retry = mode == "last_live_retryable"
                            self.assertEqual(len(calls), 0 if mode.startswith("before") else 2 if mode.startswith("partial_") else 1)
                            self.assertEqual(stats.claimed, 1)
                            self.assertEqual(stats.retried, int(retry))
                            self.assertEqual(stats.delivered, int(delivered))
                            self.assertEqual(stats.suppressed, int(not delivered and not retry))
                            async with Database.sessionmaker()() as db:
                                final = await db.get(ExternalDeliveryLedger, ledger_uid)
                                self.assertEqual(final.status, "delivered" if delivered else "pending" if retry else "suppressed")
                                self.assertIsNone(final.claim_token)
                                if retry:
                                    self.assertIsNotNone(final.next_attempt_at)
                                    self.assertGreater(final.next_attempt_at, final.attempted_at)
                                else:
                                    self.assertIsNone(final.next_attempt_at)
                                if channel == "native_push":
                                    receipts = (await db.execute(select(NativePushDeliveryReceipt).where(
                                        NativePushDeliveryReceipt.ledger_uid == ledger_uid))).scalars().all()
                                    self.assertEqual(len(receipts), int(delivered))
                                    if receipts:
                                        self.assertEqual(receipts[0].device_uid, prior_device_uid or calls[0])
                                        self.assertEqual(receipts[0].status, "delivered")
                            print(f"SPACE_REPLY_CANCEL_WORKER_POSTGRES_PASS channel={channel} mode={mode}", flush=True)
        asyncio.run(scenario())

    def test_workers_skip_reassigned_revoked_or_rotated_targets(self):
        async def scenario():
            for channel in ("native_push", "web_push"):
                model = NativePushDevice if channel == "native_push" else WebPushSubscription
                worker = (native_push.run_native_push_worker if channel == "native_push"
                          else web_push.run_web_push_delivery_worker)
                for mode in ("owner", "inactive", "address", "credentials"):
                    with self.subTest(channel=channel, mode=mode):
                        async with reply_fixture(channel) as ids:
                            self.assertEqual(await queue_fixture(ids), ids.peer_account)
                            async with Database.sessionmaker()() as db:
                                ledger = (await db.execute(select(ExternalDeliveryLedger).where(
                                    ExternalDeliveryLedger.account_uid == ids.peer_account,
                                    ExternalDeliveryLedger.channel == channel,
                                ))).scalar_one()
                                notice_uid = UUID(ledger.aggregate_key.split(":", 1)[1])
                            calls = []
                            stale = []

                            async def deliver(target, payload):
                                calls.append(target.uid)
                                self.assertEqual(payload, space_reply_delivery.space_reply_push_payload(ids.room,
                                    web_notification_uid=notice_uid if channel == "web_push" else None))
                                if len(calls) != 1:
                                    return "synthetic-provider-receipt"
                                # The original fan-out list already exists. Commit the
                                # change on another independent connection inside first send.
                                async with Database.sessionmaker()() as db:
                                    other = (await db.execute(select(model).where(
                                        model.account_uid == ids.peer_account, model.uid != target.uid
                                    ))).scalar_one()
                                    stale.append(other.uid)
                                    if mode == "owner":
                                        other.account_uid = ids.other_account
                                    elif mode == "inactive":
                                        if channel == "native_push":
                                            other.revoked_at = datetime.utcnow()
                                        else:
                                            await db.delete(other)
                                    elif mode == "address":
                                        if channel == "native_push":
                                            other.token = f"synthetic-rotated-{uuid4()}"
                                            other.token_hash = native_push.token_fingerprint(other.token)
                                        else:
                                            other.endpoint = f"https://push.invalid/rotated-{uuid4()}"
                                            other.endpoint_hash = web_push.endpoint_fingerprint(other.endpoint)
                                    elif channel == "native_push":
                                        other.platform, other.provider = "ios", "apns"
                                    else:
                                        other.p256dh, other.auth = "rotated-key", "rotated-auth"
                                    await db.commit()
                                return "synthetic-provider-receipt"

                            provider = SimpleNamespace(configured=True, send=AsyncMock(side_effect=deliver))
                            with patch.object(type(realtime_service), "distributed", new_callable=PropertyMock, return_value=True), \
                                 patch.object(native_push, "queue_native_push_for_unread", new_callable=AsyncMock, return_value=(0, 0)):
                                stats = await worker(Database.sessionmaker(), provider=provider, max_deliveries=1)
                            self.assertEqual(len(stale), 1)
                            self.assertEqual(len(calls), 1)
                            self.assertNotIn(stale[0], calls)
                            self.assertEqual((stats.delivered, stats.retried), (1, 0))
                            async with Database.sessionmaker()() as db:
                                ledger = (await db.execute(select(ExternalDeliveryLedger).where(
                                    ExternalDeliveryLedger.account_uid == ids.peer_account,
                                    ExternalDeliveryLedger.channel == channel))).scalar_one()
                                self.assertEqual(ledger.status, "delivered")
                                if channel == "native_push":
                                    receipts = (await db.execute(select(NativePushDeliveryReceipt).where(
                                        NativePushDeliveryReceipt.ledger_uid == ledger.uid))).scalars().all()
                                    self.assertEqual([(r.device_uid, r.status) for r in receipts], [(calls[0], "delivered")])
                            print(f"SPACE_REPLY_TARGET_REVALIDATION_POSTGRES_PASS channel={channel} mode={mode}", flush=True)
        asyncio.run(scenario())

    def test_terminal_response_never_revokes_reassigned_target(self):
        async def scenario():
            for channel in ("native_push", "web_push"):
                with self.subTest(channel=channel):
                    async with reply_fixture(channel, target_count=1) as ids:
                        self.assertEqual(await queue_fixture(ids), ids.peer_account)
                        model = NativePushDevice if channel == "native_push" else WebPushSubscription
                        worker = (native_push.run_native_push_worker if channel == "native_push"
                                  else web_push.run_web_push_delivery_worker)
                        calls = []
                        async def deliver(target, payload):
                            calls.append(target.uid)
                            await change_fixture(model, model.uid == target.uid, account_uid=ids.other_account)
                            if channel == "native_push":
                                raise native_push.NativePushProviderError("synthetic_terminal", retryable=False, terminal_device=True)
                            raise web_push.WebPushProviderError("synthetic_terminal", retryable=False, terminal_subscription=True)
                        provider = SimpleNamespace(configured=True, send=AsyncMock(side_effect=deliver))
                        with patch.object(type(realtime_service), "distributed", new_callable=PropertyMock, return_value=True), \
                             patch.object(native_push, "queue_native_push_for_unread", new_callable=AsyncMock, return_value=(0, 0)):
                            stats = await worker(Database.sessionmaker(), provider=provider, max_deliveries=1)
                        self.assertEqual(len(calls), 1)
                        async with Database.sessionmaker()() as db:
                            row = await db.get(model, calls[0])
                            self.assertIsNotNone(row)
                            self.assertEqual(row.account_uid, ids.other_account)
                            if channel == "native_push":
                                self.assertIsNone(row.revoked_at)
                                self.assertEqual(stats.terminal_devices_revoked, 0)
                            else:
                                self.assertEqual(stats.terminal_subscriptions_removed, 0)
                        print(f"SPACE_REPLY_TERMINAL_TARGET_REVALIDATION_POSTGRES_PASS channel={channel}", flush=True)
        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
