"""Case-safe personal Space reply notifications (not an all-messages engagement blast).

Room reply must reference an actual parent IN THE SAME room, authored by an
active Account member who is neither sender nor blocked. Evidence never includes
message plaintext or peer handles. Ledger dedupe is immutable per reply UID.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from uuid import UUID

from sqlalchemy import and_, exists, literal, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from components.identity.model import Account, AccountRelationship
from components.message.model import Message
from components.notification.model import (
    ExternalDeliveryLedger, MessageNotificationPreference, UserNotification,
    NativePushDevice, WebPushSubscription,
)
from components.room.model import Room
from components.space.model import SpaceMembership
from socket_manager import private_manager
from utils.logger import setup_logger

logger = setup_logger(__name__)
SPACE_REPLY_KIND = "space_reply"


def space_reply_push_payload(room_uid: UUID) -> dict[str, str]:
    return {
        "type": "space_reply",
        "title": "Ответ в пространстве PubChat",
        "body": "Ответили на ваше сообщение.",
        "url": f"/spaces/{room_uid}",
        "room_uid": str(room_uid),
        "tag": f"pubchat-space-reply:{room_uid}",
    }


def _eligibility_predicates(room_uid, sender_account_uid, recipient_account_uid):
    # Use Room.uid (public UUID), not its integer primary key. These predicates
    # also join the canonical reply/parent and unread event in one snapshot.
    return (
        sender_account_uid != recipient_account_uid,
        exists(select(Room.uid).where(Room.uid == room_uid, Room.is_active.is_(True))),
        exists(select(SpaceMembership.uid).where(
            SpaceMembership.room_uid == room_uid,
            SpaceMembership.account_uid == recipient_account_uid,
            SpaceMembership.status == "active",
        )),
        ~exists(select(AccountRelationship.id).where(
            AccountRelationship.relation_type == "block",
            or_(
                and_(AccountRelationship.from_account_uid == sender_account_uid,
                     AccountRelationship.to_account_uid == recipient_account_uid),
                and_(AccountRelationship.from_account_uid == recipient_account_uid,
                     AccountRelationship.to_account_uid == sender_account_uid),
            ),
        )),
    )


async def eligible_space_reply(
    db: AsyncSession, room_uid: UUID, sender_account_uid: UUID, recipient_account_uid: UUID,
) -> bool:
    if sender_account_uid == recipient_account_uid:
        return False
    return (await db.execute(select(literal(True)).where(*_eligibility_predicates(
        room_uid, sender_account_uid, recipient_account_uid,
    )))).scalar_one_or_none() is True


async def _live_reply_accounts(
    db: AsyncSession, *, room_uid: UUID, message_uid: UUID,
    parent_uid: UUID | None = None, sender_legacy_uid: UUID | None = None,
    recipient_account_uid: UUID | None = None, notification_uid: UUID | None = None,
) -> tuple[UUID, UUID] | None:
    """Resolve authoritative live reply, parent and recipient in one SQL snapshot.

    No locks are held across provider IO. A committed deletion/read before the
    final per-target check suppresses future sends; an already started send
    cannot be retracted. Formatted messages and previous inbox references are
    not sufficient evidence of current recipient eligibility.
    """
    parent = aliased(Message, name="reply_parent")
    sender = aliased(Account, name="reply_sender")
    recipient = aliased(Account, name="reply_recipient")
    statement = (
        select(sender.uid, recipient.uid).select_from(Message)
        .join(parent, parent.uid == Message.reply_to_uid)
        .join(sender, sender.legacy_user_uid == Message.author_uid)
        .join(recipient, recipient.legacy_user_uid == parent.author_uid)
        .where(
            Message.uid == message_uid, Message.room_uid == room_uid,
            Message.content_type != "deleted", parent.room_uid == room_uid,
            parent.content_type != "deleted", sender.status == "active",
            sender.deleted_at.is_(None), recipient.status == "active",
            recipient.deleted_at.is_(None),
            *_eligibility_predicates(room_uid, sender.uid, recipient.uid),
        )
    )
    if parent_uid is not None:
        statement = statement.where(parent.uid == parent_uid)
    if sender_legacy_uid is not None:
        statement = statement.where(Message.author_uid == sender_legacy_uid)
    if recipient_account_uid is not None:
        statement = statement.where(recipient.uid == recipient_account_uid)
    if notification_uid is not None:
        statement = statement.where(exists(select(UserNotification.uid).where(
            UserNotification.uid == notification_uid,
            UserNotification.account_uid == recipient.uid,
            UserNotification.kind == SPACE_REPLY_KIND,
            UserNotification.context_room_uid == room_uid,
            UserNotification.dedupe_key == f"reply:{message_uid}",
            UserNotification.read_at.is_(None),
        )))
    row = (await db.execute(statement)).one_or_none()
    return (row[0], row[1]) if row is not None else None


async def queue_space_reply(
    db: AsyncSession, *, room_uid: UUID, sender_legacy_uid: UUID, formatted_message: dict,
) -> UUID | None:
    """Persist personal reply once; never leak other-room references or original content."""
    reply = formatted_message.get("reply_to")
    if not isinstance(reply, dict) or not reply.get("uid") or not formatted_message.get("uid"):
        return None
    try:
        reply_uid = UUID(str(reply["uid"]))
        message_uid = UUID(str(formatted_message["uid"]))
    except (ValueError, TypeError, AttributeError):
        return None

    accounts = await _live_reply_accounts(
        db, room_uid=room_uid, message_uid=message_uid,
        parent_uid=reply_uid, sender_legacy_uid=sender_legacy_uid,
    )
    if accounts is None:
        return None
    _, recipient_account = accounts

    current = datetime.utcnow()
    record = (
        insert(UserNotification)
        .values(
            account_uid=recipient_account, kind=SPACE_REPLY_KIND,
            dedupe_key=f"reply:{message_uid}",
            title="Ответ на ваше сообщение",
            body="В пространстве ответили на ваше сообщение.",
            context_room_uid=room_uid,
            created_at=current,
        )
        .on_conflict_do_nothing(constraint="uq_user_notification_dedupe")
        .returning(UserNotification.uid)
    )
    # Record the reference before queuing external pushes to avoid a notification
    # that cannot be found in the user's in-app inbox.
    notif_uid = (await db.execute(record)).scalar_one_or_none()
    if notif_uid is None:
        await db.rollback()
        return recipient_account

    preferences = await db.get(MessageNotificationPreference, recipient_account)
    channels = []
    if preferences and preferences.web_push_space:
        existing = (await db.execute(
            select(WebPushSubscription.uid).where(WebPushSubscription.account_uid == recipient_account).limit(1)
        )).scalar_one_or_none()
        if existing:
            channels.append("web_push")
    if preferences and preferences.native_push_space:
        existing = (await db.execute(
            select(NativePushDevice.uid).where(
                NativePushDevice.account_uid == recipient_account,
                NativePushDevice.revoked_at.is_(None),
            ).limit(1)
        )).scalar_one_or_none()
        if existing:
            channels.append("native_push")

    for channel in channels:
        # A busy discussion may contain many direct replies: keep all inbox
        # entries but rate-limit OS notifications per Account + channel.
        recent = (await db.execute(
            select(ExternalDeliveryLedger.uid).where(
                ExternalDeliveryLedger.account_uid == recipient_account,
                ExternalDeliveryLedger.channel == channel,
                ExternalDeliveryLedger.aggregate_key.like("space-reply:%"),
                ExternalDeliveryLedger.created_at >= current - timedelta(seconds=90),
                ExternalDeliveryLedger.status != "suppressed",
            ).limit(1)
        )).scalar_one_or_none()
        if recent is not None:
            continue
        await db.execute(
            insert(ExternalDeliveryLedger).values(
                account_uid=recipient_account,
                channel=channel,
                aggregate_key=f"space-reply:{notif_uid}",
                dedupe_key=f"space-reply:{notif_uid}",
                status="pending", unread_count=1, dialog_count=1,
                attempt_count=0, next_attempt_at=current,
                created_at=current, updated_at=current,
            ).on_conflict_do_nothing(constraint="uq_external_delivery_dedupe")
        )
    await db.commit()

    try:
        await private_manager.send_to_user(recipient_account, {
            "type": "space_reply_notification",
            "notification_uid": str(notif_uid),
            "room_uid": str(room_uid),
            "message_uid": str(message_uid),
            "title": "Ответ на ваше сообщение",
            "created_at": current.isoformat(),
        })
    except Exception:
        # The persisted inbox is authoritative and can be retrieved later.
        logger.warning("Realtime reply notification unavailable; durable inbox remains", exc_info=True)
    return recipient_account


async def space_reply_claim_payload(db: AsyncSession, aggregate_key: str, account_uid: UUID) -> dict | None:
    """Re-check live room membership, block and user-read state before external delivery."""
    if not aggregate_key.startswith("space-reply:"):
        return None
    try:
        uid = UUID(aggregate_key.split(":", 1)[1])
    except (TypeError, ValueError):
        return None
    item = await db.get(UserNotification, uid)
    if item is None or item.account_uid != account_uid or item.kind != SPACE_REPLY_KIND or item.read_at is not None:
        return None
    if item.context_room_uid is None or not item.dedupe_key.startswith("reply:"):
        return None
    try:
        message_uid = UUID(item.dedupe_key.split(":", 1)[1])
    except (TypeError, ValueError):
        return None
    accounts = await _live_reply_accounts(
        db, room_uid=item.context_room_uid, message_uid=message_uid,
        recipient_account_uid=account_uid, notification_uid=uid,
    )
    if accounts is None:
        return None
    return space_reply_push_payload(item.context_room_uid)
