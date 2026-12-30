"""Opt-in first-party mentions in canonical plaintext Space messages.

An @token is only a bounded candidate. Neither a client-supplied identity nor
the spelling proves delivery authority. The insertion and later resolution
both require a current visible primary Persona and live room/account access.
No external delivery ledger is created by this module.
"""
from __future__ import annotations

import asyncio
import re
from datetime import datetime
from uuid import UUID

from sqlalchemy import and_, exists, func, literal, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, joinedload

from components.identity.model import Account, Persona, PrivacySettings
from components.message.model import Message
from components.moderation.model import PlatformRestriction
from components.notification.model import MessageNotificationPreference, UserNotification
from components.room.model import RoomBan
from components.space.model import SpaceMembership
from socket_manager import private_manager
from utils.logger import setup_logger

logger = setup_logger(__name__)
SPACE_MENTION_KIND = "space_mention"
MAX_MENTIONS = 5
# Only a token at the beginning or separated by whitespace/open punctuation.
# A dotted handle is a complete token, including a trailing dot if registered;
# never trim to a shorter person's handle or partially match Unicode/URL/email.
_MENTION_TOKEN = re.compile(r"(?:^|(?<=[\s(\[{]))@([A-Za-z0-9_.]+)(?=$|[\s,;:!?)\]}])")


def mention_handles(text: str | None) -> tuple[str, ...]:
    if not isinstance(text, str) or not text:
        return ()
    result: dict[str, None] = {}
    for match in _MENTION_TOKEN.finditer(text):
        handle = match.group(1).lower()
        if 3 <= len(handle) <= 32:
            result.setdefault(handle, None)
        if len(result) == MAX_MENTIONS:
            break
    return tuple(result)


def _not_restricted(account, room_uid, capabilities):
    now = datetime.utcnow()
    # Same current status/time/scope semantics as active_restriction_for_subject;
    # enforce within INSERT SELECT to avoid an intermediate authorization race.
    return ~exists(select(PlatformRestriction.uid).where(
        PlatformRestriction.target_account_uid == account.uid,
        PlatformRestriction.status == "active",
        PlatformRestriction.starts_at <= now,
        or_(PlatformRestriction.expires_at.is_(None), PlatformRestriction.expires_at > now),
        PlatformRestriction.capability.in_(capabilities),
        or_(PlatformRestriction.scope_type == "platform", and_(
            PlatformRestriction.scope_type == "space", PlatformRestriction.scope_uid == room_uid)),
    ))


def _not_room_banned(account, room_uid):
    return ~exists(select(RoomBan.id).where(
        RoomBan.room_uid == room_uid, RoomBan.user_uid == account.legacy_user_uid,
        RoomBan.is_active.is_(True),
        or_(RoomBan.expires_at.is_(None), RoomBan.expires_at > datetime.utcnow()),
    ))


def _eligible_mentions(room_uid, message_uid, text, handles, *,
                       sender_legacy_uid=None, recipient_uid=None, notification_uid=None):
    # Reuse the reply's Account+room, active membership and two-way block predicates.
    from components.notification.space_reply_delivery import _eligibility_predicates
    sender = aliased(Account, name="mention_sender")
    recipient = aliased(Account, name="mention_recipient")
    parent = aliased(Message, name="mention_reply_parent")
    statement = (select(recipient.uid.label("account_uid")).select_from(Message)
        .join(sender, sender.legacy_user_uid == Message.author_uid)
        .join(Persona, func.lower(Persona.handle).in_(handles))
        .join(recipient, recipient.uid == Persona.account_uid)
        .join(PrivacySettings, PrivacySettings.persona_uid == Persona.uid)
        .join(MessageNotificationPreference, MessageNotificationPreference.account_uid == recipient.uid)
        .where(
            Message.uid == message_uid, Message.room_uid == room_uid,
            Message.content_type == "text", Message.text == text,
            sender.status == "active", sender.deleted_at.is_(None),
            recipient.status == "active", recipient.deleted_at.is_(None),
            recipient.legacy_user_uid.is_not(None), Persona.is_primary.is_(True),
            PrivacySettings.profile_visibility.in_(["public", "shared_spaces"]),
            MessageNotificationPreference.space_mentions_in_app.is_(True),
            *_eligibility_predicates(room_uid, sender.uid, recipient.uid),
            exists(select(SpaceMembership.uid).where(
                SpaceMembership.room_uid == room_uid, SpaceMembership.account_uid == sender.uid,
                SpaceMembership.status == "active",
            )),
            _not_room_banned(sender, room_uid), _not_room_banned(recipient, room_uid),
            _not_restricted(sender, room_uid, ["account.access", "space.chat.send"]),
            _not_restricted(recipient, room_uid, ["account.access"]),
            # A canonical reply to this person wins even on a retry/failure.
            ~exists(select(parent.uid).where(
                parent.uid == Message.reply_to_uid, parent.room_uid == room_uid,
                parent.content_type != "deleted", parent.author_uid == recipient.legacy_user_uid,
            )),
        ))
    if sender_legacy_uid is not None:
        statement = statement.where(Message.author_uid == sender_legacy_uid)
    if recipient_uid is not None:
        statement = statement.where(recipient.uid == recipient_uid)
    if notification_uid is not None:
        statement = statement.where(exists(select(UserNotification.uid).where(
            UserNotification.uid == notification_uid,
            UserNotification.account_uid == recipient.uid,
            UserNotification.kind == SPACE_MENTION_KIND,
            UserNotification.context_room_uid == room_uid,
            UserNotification.dedupe_key == f"mention:{message_uid}",
        )))
    return statement


async def queue_space_mentions(db: AsyncSession, *, room_uid: UUID,
                               sender_legacy_uid: UUID, formatted_message: dict) -> set[UUID]:
    # The formatted frame is just a cheap negative filter. No account or @token
    # from it can grant eligibility; resolve against the committed plaintext.
    frame_text = formatted_message.get("content")
    if formatted_message.get("content_type") != "text" or not isinstance(frame_text, str) or "@" not in frame_text:
        return set()
    try:
        message_uid = UUID(str(formatted_message.get("uid")))
    except (ValueError, TypeError):
        return set()
    text = (await db.execute(select(Message.text).where(
        Message.uid == message_uid, Message.room_uid == room_uid,
        Message.author_uid == sender_legacy_uid, Message.content_type == "text",
    ))).scalar_one_or_none()
    handles = mention_handles(text)
    if not handles:
        return set()
    candidates = _eligible_mentions(room_uid, message_uid, text, handles,
                                    sender_legacy_uid=sender_legacy_uid)
    source = candidates.subquery()
    # PostgreSQL supplies a distinct UUID for every row, unlike a Python default
    # inside INSERT SELECT. Unique account/kind/message dedupe is race-safe.
    rows = (await db.execute(insert(UserNotification).from_select(
        ["uid", "account_uid", "kind", "dedupe_key", "title", "body", "context_room_uid", "created_at"],
        select(func.gen_random_uuid(), source.c.account_uid, literal(SPACE_MENTION_KIND),
               literal(f"mention:{message_uid}"), literal("Вас упомянули в пространстве"),
               literal("В пространстве вас упомянули."), literal(room_uid), literal(datetime.utcnow())),
    ).on_conflict_do_nothing(constraint="uq_user_notification_dedupe").returning(
        UserNotification.account_uid, UserNotification.uid))).all()
    await db.commit()
    # Recheck after commit before best-effort notification. A committed opt-out,
    # edit or access revocation suppresses the realtime frame; no catch-up job.
    eligible = set((await db.execute(candidates)).scalars().all())
    await db.rollback()  # Release the read-only snapshot before realtime IO.
    current = datetime.utcnow().isoformat()
    tasks = [private_manager.send_to_user(account_uid, {
        "type": "space_mention_notification",
        "notification_uid": str(notice_uid), "room_uid": str(room_uid),
        "title": "Вас упомянули в пространстве", "created_at": current,
    }) for account_uid, notice_uid in rows if account_uid in eligible]
    if tasks:
        for result in await asyncio.gather(*tasks, return_exceptions=True):
            if isinstance(result, Exception):
                logger.warning("Realtime mention unavailable; durable inbox remains")
    return eligible


async def resolve_space_mention_target(db: AsyncSession, *, notification_uid: UUID,
                                       room_uid: UUID, recipient_uid: UUID, dedupe_key: str) -> dict | None:
    if not dedupe_key.startswith("mention:"):
        return None
    try:
        message_uid = UUID(dedupe_key.split(":", 1)[1])
    except (ValueError, TypeError):
        return None
    text = (await db.execute(select(Message.text).where(
        Message.uid == message_uid, Message.room_uid == room_uid, Message.content_type == "text",
    ))).scalar_one_or_none()
    handles = mention_handles(text)
    if not handles:
        return None
    result = (await db.execute(_eligible_mentions(
        room_uid, message_uid, text, handles, recipient_uid=recipient_uid,
        notification_uid=notification_uid,
    ).add_columns(Message).options(joinedload(Message.author)))).one_or_none()
    if result is None:
        return None
    # Only the mentioned text itself; a quote/snapshot is not this notification's
    # addressed object, and old metadata must never disclose another reference.
    message = Message.format_message(result[1], include_reply_details=False)
    message["media_metadata"] = None
    return message
