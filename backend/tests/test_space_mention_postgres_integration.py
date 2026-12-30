"""Actual PostgreSQL addressed mention semantics; no provider credentials/IO."""
import asyncio
import os
import unittest
from datetime import datetime, timedelta
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from sqlalchemy import delete, select, update
from components.identity.model import Account, AccountRelationship, Persona, PrivacySettings
from components.message.model import Message
from components.moderation.model import PlatformRestriction
from components.notification.message_delivery import DEFAULT_MESSAGE_NOTIFICATION_PREFERENCES
from components.notification.model import ExternalDeliveryLedger, MessageNotificationPreference, UserNotification
from components.notification.space_mention_delivery import mention_handles, queue_space_mentions
from components.notification.space_reply_delivery import resolve_space_reply_notification
from components.room.model import Room, RoomBan
from components.space.model import SpaceMembership
from database import Database
from tests.test_space_reply_postgres_integration import reply_fixture

class MentionSyntaxTests(unittest.TestCase):
    def test_exact_bounded_tokens_not_email_url_prefix_or_unicode_spoof(self):
        for text in ["name@Alice.com", "https://e.test/@Alice", "@Alice-suffix", "@Aliceя",
                     "＠Alice", "@Ali", "@alice@other", "x@Alice", "@a", "@"+"a"*33]:
            expected = ("ali",) if text == "@Ali" else ()
            self.assertEqual(mention_handles(text), expected, text)
        self.assertEqual(mention_handles("(@Alice) @alice @x.y, @valid_1! @dot.end."), ("alice","x.y","valid_1","dot.end."))
        self.assertEqual(mention_handles("@one @two @three @four @five @six"), ("one","two","three","four","five"))
        self.assertFalse(DEFAULT_MESSAGE_NOTIFICATION_PREFERENCES["space_mentions_in_app"])


@unittest.skipUnless(os.getenv("PUBCHAT_POSTGRES_INTEGRATION") == "1", "Requires isolated PostgreSQL integration database")
class SpaceMentionPostgresIntegrationTests(unittest.TestCase):
    def test_atomic_consent_primary_privacy_acl_reply_priority_and_exact_read(self):
        import httpx
        from app import app
        from utils.jwt import create_access_token

        async def scenario():
            async with reply_fixture() as ids:
                suffix=uuid4().hex[:12]
                writer_handle, peer_handle, other_handle, hidden_handle = [p+suffix for p in ("wr","pe","ot","hi")]
                personas = [Persona(uid=uuid4(),account_uid=uid,handle=handle,display_name=handle,is_primary=primary)
                    for uid,handle,primary in ((ids.writer_account,writer_handle,True),(ids.peer_account,peer_handle,True),
                    (ids.other_account,other_handle,True),(ids.peer_account,hidden_handle,False))]
                async with Database.sessionmaker()() as db:
                    db.add_all(personas)
                    await db.flush()
                    db.add_all([PrivacySettings(persona_uid=p.uid,profile_visibility="shared_spaces" if p.is_primary else "private") for p in personas])
                    # Existing reply consent must not silently enable mentions.
                    db.add_all([MessageNotificationPreference(account_uid=uid,web_push_space=True,native_push_space=True,
                        space_mentions_in_app=(uid == ids.other_account)) for uid in (ids.peer_account,ids.other_account)])
                    await db.commit()
                async def set_field(model, predicate, **fields):
                    async with Database.sessionmaker()() as db:
                        await db.execute(update(model).where(predicate).values(**fields))
                        await db.commit()
                async def make(text, *, reply_to_uid=None, content_type="text"):
                    uid=uuid4()
                    async with Database.sessionmaker()() as db:
                        db.add(Message(uid=uid,room_uid=ids.room,author_uid=ids.writer,text=text,
                                       content_type=content_type,reply_to_uid=reply_to_uid))
                        await db.commit()
                    return uid
                async def queue(uid, text, *, sender=ids.writer, room=ids.room, content_type="text"):
                    async with Database.sessionmaker()() as db:
                        return await queue_space_mentions(db,room_uid=room,sender_legacy_uid=sender,
                            formatted_message={"uid":str(uid),"content":text,"content_type":content_type})
                async def notices(uid):
                    async with Database.sessionmaker()() as db:
                        return (await db.execute(select(UserNotification).where(
                            UserNotification.kind=="space_mention",UserNotification.dedupe_key==f"mention:{uid}"
                        ))).scalars().all()
                with patch("components.notification.space_mention_delivery.private_manager.send_to_user",new_callable=AsyncMock) as send:
                    # Opt-out, hidden persona, self and forged client frame.
                    source=await make(f"@{peer_handle} @{writer_handle} @{hidden_handle}")
                    self.assertEqual(await queue(source,f"@{other_handle}"),set())
                    self.assertFalse(await notices(source))
                    self.assertEqual(send.await_count,0)
                    await set_field(MessageNotificationPreference,MessageNotificationPreference.account_uid==ids.peer_account,space_mentions_in_app=True)
                    # Current membership and sender identity are required, not client hints.
                    forged=await make("No tagged user")
                    self.assertEqual(await queue(forged,f"@{peer_handle}"),set())
                    self.assertEqual(await queue(source,f"@{peer_handle}",sender=ids.other),set())
                    self.assertEqual(await queue(source,f"@{peer_handle}",room=ids.foreign_room),set())
                    media=await make(f"@{peer_handle}",content_type="image")
                    self.assertEqual(await queue(media,f"@{peer_handle}"),set())
                    # Concurrent attempts and repeated aliases: one durable notice per recipient.
                    both_text=f"@{peer_handle.upper()} @{peer_handle} @{other_handle} @{hidden_handle}"
                    both=await make(both_text)
                    outcomes=await asyncio.gather(queue(both,both_text),queue(both,both_text))
                    self.assertEqual(outcomes,[{ids.peer_account,ids.other_account}]*2)
                    rows=await notices(both)
                    self.assertEqual({row.account_uid for row in rows},{ids.peer_account,ids.other_account})
                    self.assertEqual(len(rows),2)
                    self.assertEqual(send.await_count,2)
                    for call in send.await_args_list:
                        payload=call.args[1]
                        self.assertEqual(set(payload),{"type","notification_uid","room_uid","title","created_at"})
                        self.assertNotIn(peer_handle,str(payload))
                        self.assertNotIn(other_handle,str(payload))
                    # Quoted recipient gets reply priority even if reply delivery is not attempted.
                    quoted=await make(both_text,reply_to_uid=ids.parent)
                    self.assertEqual(await queue(quoted,both_text),{ids.other_account})
                    self.assertEqual({row.account_uid for row in await notices(quoted)},{ids.other_account})
                    # Bidirectional block, active membership, bans, hidden primary and current consent.
                    for block_from,block_to in ((ids.writer_account,ids.peer_account),(ids.peer_account,ids.writer_account)):
                        async with Database.sessionmaker()() as db:
                            db.add(AccountRelationship(from_account_uid=block_from,to_account_uid=block_to,relation_type="block"))
                            await db.commit()
                        blocked=await make(f"@{peer_handle}")
                        self.assertEqual(await queue(blocked,f"@{peer_handle}"),set())
                        async with Database.sessionmaker()() as db:
                            await db.execute(delete(AccountRelationship).where(
                                AccountRelationship.from_account_uid==block_from,AccountRelationship.to_account_uid==block_to))
                            await db.commit()
                    for model,predicate,off,on in (
                        (SpaceMembership,SpaceMembership.account_uid==ids.peer_account,{"status":"left"},{"status":"active"}),
                        (SpaceMembership,SpaceMembership.account_uid==ids.writer_account,{"status":"left"},{"status":"active"}),
                        (Account,Account.uid==ids.peer_account,{"status":"suspended"},{"status":"active"}),
                        (Room,Room.uid==ids.room,{"is_active":False},{"is_active":True}),
                        (PrivacySettings,PrivacySettings.persona_uid==personas[1].uid,{"profile_visibility":"private"},{"profile_visibility":"shared_spaces"}),
                        (MessageNotificationPreference,MessageNotificationPreference.account_uid==ids.peer_account,{"space_mentions_in_app":False},{"space_mentions_in_app":True}),
                    ):
                        await set_field(model,predicate,**off)
                        denied=await make(f"@{peer_handle}")
                        self.assertEqual(await queue(denied,f"@{peer_handle}"),set())
                        await set_field(model,predicate,**on)
                    async with Database.sessionmaker()() as db:
                        db.add(RoomBan(room_uid=ids.room,user_uid=ids.peer,banned_by_uid=ids.writer,is_active=True))
                        await db.commit()
                    banned=await make(f"@{peer_handle}")
                    self.assertEqual(await queue(banned,f"@{peer_handle}"),set())
                    await set_field(RoomBan,RoomBan.room_uid==ids.room,expires_at=datetime.utcnow()-timedelta(seconds=1))
                    expired=await make(f"@{peer_handle}")
                    self.assertEqual(await queue(expired,f"@{peer_handle}"),{ids.peer_account})
                    async with Database.sessionmaker()() as db:
                        await db.execute(delete(RoomBan).where(RoomBan.room_uid==ids.room))
                        await db.commit()
                    # Current platform and room-specific restrictions matter at
                    # the same decision point, not just at initial WS auth.
                    for target,capability,scope,scope_uid,expected in (
                        (ids.writer_account,"account.access","platform",None,set()),
                        (ids.peer_account,"account.access","platform",None,set()),
                        (ids.writer_account,"space.chat.send","space",ids.room,set()),
                        (ids.writer_account,"space.chat.send","space",ids.foreign_room,{ids.peer_account}),
                    ):
                        restriction_uid=uuid4()
                        async with Database.sessionmaker()() as db:
                            db.add(PlatformRestriction(uid=restriction_uid,target_account_uid=target,
                                capability=capability,scope_type=scope,scope_uid=scope_uid,
                                reason_code="fixture",public_explanation="fixture",
                                actor_authority_level=100,target_authority_level=0))
                            await db.commit()
                        try:
                            restricted=await make(f"@{peer_handle}")
                            self.assertEqual(await queue(restricted,f"@{peer_handle}"),expected)
                            self.assertEqual({row.account_uid for row in await notices(restricted)},expected)
                        finally:
                            async with Database.sessionmaker()() as db:
                                await db.execute(delete(PlatformRestriction).where(PlatformRestriction.uid==restriction_uid))
                                await db.commit()
                    # Exact read uses the existing authenticated opaque destination.
                    notice=next(row.uid for row in rows if row.account_uid==ids.peer_account)
                    headers=lambda uid: {"Authorization":"Bearer "+create_access_token({"user_uid":str(uid)})}
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url="http://test",trust_env=False) as client:
                        # Native HTTP reply entry point must produce mentions
                        # for another eligible member from the saved canonical text.
                        csrf=(await client.get("/csrf/get")).json()["csrf_token"]
                        with patch("views.messages.routers.room_manager.broadcast_to_room",new_callable=AsyncMock):
                            sent=await client.post(f"/messages/v2/room/{ids.parent}/reply",
                                json={"content":f"HTTP reply @{peer_handle} @{other_handle}"},
                                headers={**headers(ids.writer),"X-CSRF-Token":csrf})
                        self.assertEqual(sent.status_code,201,sent.text)
                        http_uid=sent.json()["message"]["uid"]
                        self.assertEqual({row.account_uid for row in await notices(http_uid)},{ids.other_account})
                        async def read(account=ids.peer_account,room=ids.room):
                            return await client.get(f"/notifications/v1/{notice}/space-reply",
                                params={"room_uid":str(room)},headers=headers(account))
                        res=await read()
                        self.assertEqual(res.status_code,200,res.text)
                        self.assertEqual(res.headers["cache-control"],"no-store")
                        self.assertEqual(res.json()["message"]["uid"],str(both))
                        self.assertIsNone(res.json()["message"]["media_metadata"])
                        self.assertEqual((await read(ids.other_account)).status_code,404)
                        self.assertEqual((await read(room=ids.foreign_room)).status_code,404)
                        await set_field(Message,Message.uid==both,text="No mention after edit")
                        self.assertEqual((await read()).status_code,404)
                        self.assertEqual(await queue(both,both_text),set())
                        await set_field(Message,Message.uid==both,text=both_text)
                        await set_field(SpaceMembership,SpaceMembership.account_uid==ids.peer_account,status="left")
                        self.assertEqual((await read()).status_code,404)
                        await set_field(SpaceMembership,SpaceMembership.account_uid==ids.peer_account,status="active")
                        await set_field(MessageNotificationPreference,MessageNotificationPreference.account_uid==ids.peer_account,space_mentions_in_app=False)
                        self.assertEqual((await read()).status_code,404)
                        await set_field(MessageNotificationPreference,MessageNotificationPreference.account_uid==ids.peer_account,space_mentions_in_app=True)
                        await set_field(Message,Message.uid==both,content_type="deleted")
                        self.assertEqual((await read()).status_code,404)
                    async with Database.sessionmaker()() as db:
                        self.assertIsNone((await db.execute(select(ExternalDeliveryLedger.uid).where(
                            ExternalDeliveryLedger.account_uid.in_([ids.peer_account,ids.other_account])))).scalar_one_or_none())
                    print("SPACE_MENTION_POSTGRES_PASS",flush=True)
        asyncio.run(scenario())
