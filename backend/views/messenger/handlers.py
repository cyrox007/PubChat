from uuid import UUID

from fastapi import HTTPException, Request
from sqlalchemy import and_, case, desc, func, or_, select
from sqlalchemy.orm import joinedload

from components.decorators.db import get_session
from components.message.model import PrivateMessage
from utils.logger import setup_logger

logger = setup_logger(__name__)


@get_session
async def get_dialogs(request: Request, db_session=None):
    """Return exactly one latest message per real conversation partner."""
    try:
        current_uid = UUID(request.state.user["user_uid"])

        partner_uid = case(
            (PrivateMessage.sender_uid == current_uid, PrivateMessage.receiver_uid),
            else_=PrivateMessage.sender_uid,
        )
        ranked = (
            select(
                PrivateMessage.id.label("message_id"),
                partner_uid.label("partner_uid"),
                func.row_number()
                .over(
                    partition_by=partner_uid,
                    order_by=(desc(PrivateMessage.created_at), desc(PrivateMessage.id)),
                )
                .label("row_number"),
                # Count and latest row must be read in the same PostgreSQL
                # statement snapshot; two queries can observe different
                # committed messages during the realtime bootstrap.
                func.sum(
                    case(
                        (and_(PrivateMessage.receiver_uid == current_uid,
                              PrivateMessage.is_read.is_(False)), 1),
                        else_=0,
                    )
                ).over(partition_by=partner_uid).label("unread_count"),
            )
            .where(
                or_(
                    PrivateMessage.sender_uid == current_uid,
                    PrivateMessage.receiver_uid == current_uid,
                )
            )
            .subquery()
        )

        result = await db_session.execute(
            select(PrivateMessage, ranked.c.unread_count)
            .join(ranked, ranked.c.message_id == PrivateMessage.id)
            .options(
                joinedload(PrivateMessage.sender),
                joinedload(PrivateMessage.receiver),
            )
            .where(ranked.c.row_number == 1)
            .order_by(desc(PrivateMessage.created_at), desc(PrivateMessage.id))
        )
        dialogs = []
        for message, unread_count in result.all():
            partner_id = (
                message.receiver_uid
                if str(message.sender_uid) == str(current_uid)
                else message.sender_uid
            )
            partner = (
                message.receiver
                if str(message.sender_uid) == str(current_uid)
                else message.sender
            )
            partner_key = str(partner_id)
            dialogs.append(
                {
                    "partner_id": partner_key,
                    "last_message": message.text,
                    "last_message_time": message.created_at.isoformat(),
                    "last_message_uid": str(message.uid),
                    "unread_count": int(unread_count or 0),
                    "partner": {
                        "username": getattr(partner, "username", "Unknown"),
                        "avatar": getattr(partner, "avatar", None),
                    },
                }
            )

        return {"status": "ok", "dialogs": dialogs}
    except Exception:
        logger.exception("Error fetching dialogs")
        raise HTTPException(status_code=500, detail="Internal server error")


@get_session
async def get_conversation(user_id: UUID, request: Request, db_session=None):
    try:
        current_user = request.state.user
        messages = await PrivateMessage.get_conversation(
            db_session,
            UUID(current_user["user_uid"]),
            user_id,
        )
        return {"status": "ok", "messages": messages}
    except Exception:
        logger.exception("Error fetching conversation")
        raise HTTPException(status_code=500, detail="Internal server error")
