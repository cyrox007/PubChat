"""Real PostgreSQL acceptance: client frontId maps to one canonical uid."""
import asyncio
import os
import unittest
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from sqlalchemy import delete, func, or_, select

from components.message.model import Message, PrivateMessage
from components.model_registry import ensure_models_registered
from components.room.model import Room
from components.user.model import User
from database import Database
from views.messenger.handlers import get_dialogs


@unittest.skipUnless(
    os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1",
    "PostgreSQL integration environment is not enabled",
)
class MessageFrontIdPostgresIntegrationTests(unittest.TestCase):
    def test_space_and_dm_replay_and_scope(self):
        async def scenario():
            ensure_models_registered()
            writer, recipient, room_uid = uuid4(), uuid4(), uuid4()
            client_id = str(uuid4())
            async with Database.sessionmaker()() as db:
                db.add_all([
                    User(uid=writer, username=f"front-w-{writer.hex[:8]}"),
                    User(uid=recipient, username=f"front-r-{recipient.hex[:8]}"),
                ])
                await db.flush()
                db.add(Room(uid=room_uid, name="FrontId retry integration",
                            owner_uid=writer, is_active=True))
                await db.commit()
            try:
                room_payload = {
                    "sender_uid": str(writer), "room_uid": str(room_uid),
                    "content": "first", "frontId": client_id,
                }
                async with Database.sessionmaker()() as db:
                    saved = await Message.create_message(db, room_payload)
                    self.assertEqual(saved["frontId"], client_id)
                async with Database.sessionmaker()() as db:
                    duplicate = await Message.create_message(db, {**room_payload, "content": "changed on retry"})
                    self.assertTrue(duplicate.pop("_replayed"))
                    self.assertEqual(saved["uid"], duplicate["uid"])
                    self.assertEqual(duplicate["content"], "first")
                async with Database.sessionmaker()() as db:
                    other_author = await Message.create_message(db, {
                        **room_payload, "sender_uid": str(recipient), "content": "legitimate peer",
                    })
                    self.assertNotEqual(other_author["uid"], saved["uid"])
                dm_payload = {
                    "sender_uid": str(writer), "receiver_uid": str(recipient),
                    "content": "DM original", "content_type": "text", "frontId": client_id,
                }
                async with Database.sessionmaker()() as db:
                    first = await PrivateMessage.create_private_message(db, dm_payload)
                async with Database.sessionmaker()() as db:
                    replay = await PrivateMessage.create_private_message(db, {**dm_payload, "content": "bad retry"})
                    self.assertTrue(replay.pop("_replayed"))
                    self.assertEqual(first["uid"], replay["uid"])
                    self.assertEqual(replay["content"], "DM original")
                async with Database.sessionmaker()() as db:
                    count = (await db.execute(select(func.count(Message.uid)).where(
                        Message.room_uid == room_uid, Message.author_uid == writer,
                        Message.front_id == client_id,
                    ))).scalar_one()
                    self.assertEqual(count, 1)
            finally:
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(PrivateMessage).where(
                        PrivateMessage.sender_uid == writer, PrivateMessage.receiver_uid == recipient,
                        PrivateMessage.front_id == client_id,
                    ))
                    await db.execute(delete(Message).where(Message.room_uid == room_uid))
                    await db.execute(delete(Room).where(Room.uid == room_uid))
                    await db.execute(delete(User).where(User.uid.in_([writer, recipient])))
                    await db.commit()
        async def isolated_scenario():
            try:
                await scenario()
            finally:
                # asyncpg pool connections belong to the current event loop.
                # Dispose before unittest runs the next asyncio.run scenario.
                await Database.get_engine().dispose()
        asyncio.run(isolated_scenario())


    def test_message_actions_use_public_uid_and_preserve_access(self):
        """PrivateMessage's ORM primary key is integer, not its exposed UUID."""
        async def scenario():
            import httpx
            from fastapi import HTTPException
            from app import app
            from components.identity.model import Account
            from components.message.actions import load_message, toggle_reaction, edit_message
            from components.message.reaction_model import MessageReaction
            from utils.jwt import create_access_token

            ensure_models_registered()
            owner, peer, outsider, room_uid, dm_uid, room_message_uid = (uuid4() for _ in range(6))
            users = [owner, peer, outsider]
            async with Database.sessionmaker()() as db:
                db.add_all([User(uid=uid, username=f"uid-{uid.hex[:18]}") for uid in users])
                await db.flush()
                db.add_all([Account(uid=uid, legacy_user_uid=uid, status="active", trust_level="new") for uid in users])
                db.add(Room(uid=room_uid, name="Public UID fixture", owner_uid=owner, is_active=True))
                await db.flush()
                db.add_all([
                    PrivateMessage(uid=dm_uid, sender_uid=owner, receiver_uid=peer, content_type="text", text="private fixture"),
                    Message(uid=room_message_uid, author_uid=owner, room_uid=room_uid, content_type="text", text="room fixture"),
                ])
                await db.commit()
            try:
                async with Database.sessionmaker()() as db:
                    message = await load_message(db, "messenger", dm_uid)
                    self.assertIsInstance(message.id, int)
                    self.assertEqual(message.uid, dm_uid)
                    self.assertEqual((await load_message(db, "room", room_message_uid)).uid, room_message_uid)
                    with self.assertRaises(HTTPException) as missing:
                        await load_message(db, "messenger", uuid4())
                    self.assertEqual(missing.exception.status_code, 404)
                    with self.assertRaises(HTTPException) as forbidden:
                        await toggle_reaction(db, "messenger", dm_uid, outsider, "👍")
                    self.assertEqual(forbidden.exception.status_code, 403)
                    result = await toggle_reaction(db, "messenger", dm_uid, peer, "👍")
                    self.assertTrue(result["selected"])
                    self.assertEqual(result["reactions"], [{"emoji":"👍", "count":1, "selected":True}])
                    with self.assertRaises(HTTPException) as not_author:
                        await edit_message(db, "messenger", dm_uid, peer, "not owner")
                    self.assertEqual(not_author.exception.status_code, 403)
                    changed = await edit_message(db, "messenger", dm_uid, owner, "edited fixture")
                    self.assertEqual(changed["uid"], str(dm_uid))
                # Actual HTTP read is the production endpoint that returned
                # asyncpg.DataError/22000 on every DM message bubble.
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                    def auth(uid):
                        return {"Authorization": "Bearer " + create_access_token({"user_uid":str(uid)})}
                    url = f"/messages/v2/messenger/{dm_uid}/reactions"
                    response = await client.get(url, headers=auth(peer))
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json()["reactions"], [{"emoji":"👍", "count":1, "selected":True}])
                    self.assertEqual((await client.get(url, headers=auth(outsider))).status_code, 403)
                    self.assertEqual((await client.get(f"/messages/v2/messenger/{uuid4()}/reactions", headers=auth(owner))).status_code, 404)
            finally:
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(MessageReaction).where(MessageReaction.message_uid.in_([dm_uid, room_message_uid])))
                    await db.execute(delete(PrivateMessage).where(PrivateMessage.uid == dm_uid))
                    await db.execute(delete(Message).where(Message.uid == room_message_uid))
                    await db.execute(delete(Room).where(Room.uid == room_uid))
                    await db.execute(delete(Account).where(Account.uid.in_(users)))
                    await db.execute(delete(User).where(User.uid.in_(users)))
                    await db.commit()
        async def isolated():
            try:
                await scenario()
            finally:
                await Database.dispose()
        asyncio.run(isolated())

    def test_dialog_snapshot_reads_latest_and_unread_in_one_postgres_statement(self):
        async def scenario():
            ensure_models_registered()
            owner, peer, second, outsider = (uuid4() for _ in range(4))
            users = [owner, peer, second, outsider]
            start = datetime(2026, 1, 1)

            def message(sender, receiver, offset, read=False):
                return PrivateMessage(
                    uid=uuid4(), sender_uid=sender, receiver_uid=receiver,
                    content_type="text", text=f"snapshot-{offset}",
                    created_at=start + timedelta(seconds=offset), is_read=read,
                )

            async with Database.sessionmaker()() as db:
                db.add_all([User(uid=user, username=f"dialog-{user.hex[:12]}") for user in users])
                await db.flush()
                latest = message(owner, peer, 20)
                latest_uid = str(latest.uid)
                db.add_all([
                    *[message(peer, owner, n) for n in range(5)],
                    message(peer, owner, 6, True), latest,
                    message(second, owner, 7), message(peer, outsider, 8),
                ])
                await db.commit()
            request = SimpleNamespace(state=SimpleNamespace(user={"user_uid":str(owner)}))

            async def snapshot():
                async with Database.sessionmaker()() as db:
                    # Assert one real PostgreSQL statement and not the previous
                    # pair of independently visible read-committed snapshots.
                    with patch.object(db, "execute", new=AsyncMock(wraps=db.execute)) as execute:
                        response = await get_dialogs.__wrapped__(request, db_session=db)
                        self.assertEqual(execute.await_count, 1)
                    self.assertEqual(response["status"], "ok")
                    return {row["partner_id"]:row for row in response["dialogs"]}

            try:
                first = await snapshot()
                self.assertEqual(set(first), {str(peer),str(second)})
                self.assertEqual(first[str(peer)]["unread_count"], 5)
                self.assertEqual(first[str(peer)]["last_message_uid"], latest_uid)
                self.assertEqual(first[str(second)]["unread_count"], 1)
                async with Database.sessionmaker()() as db:
                    incoming = message(peer, owner, 21)
                    incoming_uid = str(incoming.uid)
                    db.add(incoming)
                    await db.commit()
                later = await snapshot()
                self.assertEqual(later[str(peer)]["unread_count"], 6)
                self.assertEqual(later[str(peer)]["last_message_uid"], incoming_uid)
            finally:
                async with Database.sessionmaker()() as db:
                    await db.execute(delete(PrivateMessage).where(or_(
                        PrivateMessage.sender_uid.in_(users), PrivateMessage.receiver_uid.in_(users),
                    )))
                    await db.execute(delete(User).where(User.uid.in_(users)))
                    await db.commit()
        async def isolated_scenario():
            try:
                await scenario()
            finally:
                # asyncpg pool connections belong to the current event loop.
                # Dispose before unittest runs the next asyncio.run scenario.
                await Database.get_engine().dispose()
        asyncio.run(isolated_scenario())


if __name__ == "__main__":
    unittest.main()
