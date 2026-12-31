from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from components.identity.model import Account, Persona
from components.identity.service import persona_projection, _role_name
from components.moderation.account_access import account_access_projection
from components.moderation.policy import effective_authority_level
from components.message.model import Message, PrivateMessage
from components.room.model import Room, RoomMember
from components.user.model import Penalty, User


async def resolve_admin_subject(db: AsyncSession, uid, *, lock: bool = False):
    # The profile route accepts a canonical Account UID or a legacy User UID.
    # Do not silently choose another subject when the mappings conflict.
    query = select(Account).where(or_(Account.uid == uid, Account.legacy_user_uid == uid))
    if lock:
        query = query.with_for_update()
    accounts = (await db.execute(query)).scalars().all()
    if len(accounts) > 1:
        raise HTTPException(status_code=409, detail={"error_type": "admin_user_ambiguous"})
    account = accounts[0] if accounts else None
    if account and account.deleted_at is not None:
        raise HTTPException(status_code=404, detail={"error_type": "admin_user_not_found"})
    legacy_uid = account.legacy_user_uid if account else uid
    user = await User.get_user_by_uid(db, legacy_uid) if legacy_uid else None
    if user is None or user.deleted_at is not None:
        raise HTTPException(status_code=404, detail={"error_type": "admin_user_not_found"})
    return user, account


async def build_admin_user_projection(db: AsyncSession, user: User, account: Account | None, actor: Account) -> dict:
    persona = None
    if account:
        persona_result = await db.execute(
            select(Persona).where(
                Persona.account_uid == account.uid,
                Persona.is_primary.is_(True),
            ).limit(1)
        )
        persona = persona_result.scalar_one_or_none()

    rooms_owned = int((await db.execute(
        select(func.count(Room.uid)).where(Room.owner_uid == user.uid, Room.is_active.is_(True))
    )).scalar_one() or 0)
    rooms_joined = int((await db.execute(
        select(func.count(RoomMember.id)).where(RoomMember.user_uid == user.uid, RoomMember.is_banned.is_(False))
    )).scalar_one() or 0)
    messages_count = int((await db.execute(
        select(func.count(Message.uid)).where(Message.author_uid == user.uid)
    )).scalar_one() or 0)
    dm_sent_count = int((await db.execute(
        select(func.count(PrivateMessage.id)).where(PrivateMessage.sender_uid == user.uid)
    )).scalar_one() or 0)
    penalties_count = int((await db.execute(
        select(func.count(Penalty.id)).where(Penalty.user_uid == user.uid)
    )).scalar_one() or 0)

    target_role = await _role_name(db, account.uid) if account else user.global_role
    can_manage = bool(account and account.uid != actor.uid and
                      await effective_authority_level(db, actor.uid) > await effective_authority_level(db, account.uid))
    restriction = await account_access_projection(db, account.uid) if account else None
    return {
        "uid": str(user.uid),
        "username": user.username,
        "email": user.email,
        "phone": user.phone,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "avatar": user.avatar,
        "global_role": target_role,
        "rating": user.rating,
        "created_at": user.created_at.isoformat() if user.created_at else None,
        "last_online": user.last_online.isoformat() if user.last_online else None,
        "is_active": bool(user.is_active and account and account.status == "active" and not restriction),
        "account_access": restriction,
        "can_manage": can_manage,
        "is_verified": bool(user.is_verified),
        "deleted_at": user.deleted_at.isoformat() if user.deleted_at else None,
        "city": user.city,
        "country": user.country,
        "bio": user.bio,
        "date_of_birth": user.date_of_birth.isoformat() if user.date_of_birth else None,
        "gender": user.gender,
        "career": user.career,
        "education": user.education,
        "marital_status": user.marital_status,
        "account": {
            "uid": str(account.uid),
            "status": account.status,
            "trust_level": account.trust_level,
            "created_at": account.created_at.isoformat() if account.created_at else None,
        } if account else None,
        "persona": persona_projection(persona) if persona else None,
        "stats": {
            "rooms_owned": rooms_owned,
            "rooms_joined": rooms_joined,
            "messages": messages_count,
            "dm_sent": dm_sent_count,
            "penalties": penalties_count,
        },
    }
