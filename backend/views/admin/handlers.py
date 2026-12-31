import json
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import HTTPException, Request, Response, status
from components.device.model import UserDevice
from components.identity.model import Account
from components.room.model import Room
from utils.logger import setup_logger
from components.user.model import Penalty, User
from components.message.model import Message
from components.decorators.db import get_session

from uuid import UUID

from sqlalchemy import func, select, extract

from socket_manager import call_manager, private_manager, room_manager

logger = setup_logger(__name__)



async def get_dashboard_stats(db_session):
    """Platform aggregates and explicitly process-local WebSocket statistics."""
    now = datetime.utcnow()
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    # Keep the historical fields compatible; accounts, not legacy profiles, are
    # the authoritative population for the modern registration counters.
    legacy_total, legacy_new = (await db_session.execute(
        select(func.count(User.id), func.count(User.id).filter(User.created_at >= today))
        .where(User.deleted_at.is_(None))
    )).one()
    account_total, account_new = (await db_session.execute(
        select(func.count(Account.uid), func.count(Account.uid).filter(Account.created_at >= today))
        .where(Account.deleted_at.is_(None))
    )).one()
    total_rooms = await db_session.scalar(select(func.count(Room.id)).where(Room.is_active.is_(True)))

    gender_stats = await db_session.execute(
        select(User.gender, func.count(User.id))
        .where(User.gender.is_not(None), User.deleted_at.is_(None))
        .group_by(User.gender)
    )
    gender_data = [{"gender": g, "count": c} for g, c in gender_stats]
    geo_stats = await db_session.execute(
        select(User.country, User.city, func.count(User.id))
        .where(User.country.is_not(None), User.deleted_at.is_(None))
        .group_by(User.country, User.city)
        .order_by(func.count(User.id).desc())
        .limit(20)
    )
    geo_data = [{"country": country, "city": city, "count": count} for country, city, count in geo_stats]

    # Only select the legacy device descriptor, never refresh tokens, IPs or
    # user-agent strings. Stream to avoid materializing every ORM device row.
    device_stats = {"by_browser": {}, "by_os": {}, "by_device_type": {}, "by_brand": {}}
    active_device_count = 0
    devices = await db_session.stream_scalars(
        select(UserDevice.device_info)
        .join(User, User.uid == UserDevice.user_uid)
        .where(UserDevice.is_active.is_(True), UserDevice.expires_at >= now, User.deleted_at.is_(None))
        .execution_options(yield_per=500)
    )
    async for device_info in devices:
        active_device_count += 1
        device_data = device_info
        if isinstance(device_data, str):
            try:
                device_data = json.loads(device_data)
                if isinstance(device_data, str):
                    device_data = json.loads(device_data)
            except ValueError:
                continue
        if not isinstance(device_data, dict):
            continue
        for field, key, fallback in (
            ("browser", "by_browser", "Unknown"), ("os", "by_os", "Unknown"),
            ("device_type", "by_device_type", "Other"), ("brand", "by_brand", "Unknown"),
        ):
            value = device_data.get(field)
            value = value if isinstance(value, str) and value else fallback
            device_stats[key][value] = device_stats[key].get(value, 0) + 1
    devices_data = {
        label: [{"name": k, "count": v} for k, v in device_stats[key].items()]
        for label, key in (("browsers", "by_browser"), ("os", "by_os"), ("device_types", "by_device_type"), ("brands", "by_brand"))
    }

    activity_by_hour = await db_session.execute(
        select(extract("hour", User.last_online), func.count(User.id))
        .where(User.last_online >= now - timedelta(hours=24), User.deleted_at.is_(None))
        .group_by(extract("hour", User.last_online))
        .order_by(extract("hour", User.last_online))
    )
    activity_data = [{"hour": int(hour), "count": count} for hour, count in activity_by_hour]

    # The Redis presence indexes are per-account and per-room, with no global
    # account/room index. Never scan Redis or query every account to approximate
    # the global number. Snapshot the three local socket registries before any
    # further awaits and label both numbers and the ranking as local.
    local_room_users = {
        uid: {account_uid for _, account_uid in connections}
        for uid, connections in room_manager.room_connections.items() if connections
    }
    online_accounts = {
        uid for manager in (private_manager, call_manager)
        for uid, connections in manager.user_connections.items() if connections
    }
    for accounts in local_room_users.values():
        online_accounts.update(accounts)

    popular_rooms = []
    if local_room_users:
        room_stats = await db_session.execute(
            select(Room.id, Room.uid, Room.name, func.count(Message.uid), func.max(Message.created_at))
            .join(Message, Message.room_uid == Room.uid)
            .where(Room.uid.in_(local_room_users), Room.is_active.is_(True), Message.created_at >= now - timedelta(days=7))
            .group_by(Room.id)
        )
        for room_id, room_uid, name, messages_count, last_message_time in room_stats:
            active_users = len(local_room_users[room_uid])
            activity_score = min(messages_count / 10, 10)
            hours_since_last = max(0, (now - last_message_time).total_seconds() / 3600)
            freshness_score = 1 / (1 + hours_since_last / 24)
            online_score = min(active_users / 5, 5)
            popularity_score = 0.5 * activity_score + 0.3 * online_score + 0.2 * freshness_score
            popular_rooms.append({
                "id": room_id, "name": name, "popularity_score": round(popularity_score, 2),
                "active_users": active_users, "messages_last_week": messages_count,
                "last_activity": last_message_time.isoformat(),
            })
    popular_rooms.sort(key=lambda row: (-row["popularity_score"], row["id"]))

    recent_users = await db_session.execute(
        select(User.id, User.username, User.created_at)
        .where(User.deleted_at.is_(None))
        .order_by(User.created_at.desc(), User.id.desc())
        .limit(5)
    )
    return {
        "total_users": legacy_total,
        "new_today": legacy_new,
        "total_accounts": account_total,
        "new_accounts_today": account_new,
        "online_users": len(online_accounts),
        "online_scope": "current_process",
        "popular_rooms_scope": "current_process",
        "active_rooms": total_rooms,
        "gender_stats": gender_data,
        "geo_stats": geo_data,
        "devices_stats": {**devices_data, "active_now": active_device_count},
        "activity_stats": activity_data,
        "popular_rooms": popular_rooms[:5],
        "recent_users": [{"id": uid, "username": name, "created_at": created.isoformat()} for uid, name, created in recent_users],
    }


@get_session
async def dashboard_stats(db_session=None):
    stats = await get_dashboard_stats(db_session)
    return {
        "status": "ok",
        "stats": {
            "total_users": stats["total_users"],
            "new_today": stats["new_today"],
            "total_accounts": stats["total_accounts"],
            "new_accounts_today": stats["new_accounts_today"],
            "online_users": stats["online_users"],
            "online_scope": stats["online_scope"],
            "popular_rooms_scope": stats["popular_rooms_scope"],
            "active_rooms": stats["active_rooms"],
            "gender_data": stats["gender_stats"],
            "geo_data": stats["geo_stats"],
            "devices_data": stats["devices_stats"],
            "activity_data": stats["activity_stats"],
            "popular_rooms": stats["popular_rooms"],
            "recent_users": stats["recent_users"],
        },
    }

@get_session
async def assign_penalty(request: Request, response: Response, db_session=None):
    """
    Назначение наказания пользователю.
    """
    try:
        # Извлекаем данные из запроса
        try:
            data: dict = await request.json()
            user_uid = data.get("user_uid")
            penalty_type = data.get("penalty_type")
            expires_at = data.get("expires_at")
            reason = data.get("reason")
        except json.JSONDecodeError:
            response.status_code = status.HTTP_400_BAD_REQUEST
            return {
                'status': 'error',
                'message': "Invalid JSON data"
            }

        # Проверяем, что все необходимые поля присутствуют
        if not all([user_uid, penalty_type, expires_at]):
            response.status_code = status.HTTP_400_BAD_REQUEST
            return {
                'status': 'error',
                'message': "Недостаточно данных для назначения наказания",
                'details': {
                    'required_fields': ['user_uid', 'penalty_type', 'expires_at']
                }
            }

        # Проверяем, существует ли пользователь
        try:
            user = await User.get_user_by_uid(db_session, user_uid)
            if not user:
                response.status_code = status.HTTP_404_NOT_FOUND
                return {
                    'status': 'error',
                    'message': "Пользователь не найден"
                }
        except ValueError:
            response.status_code = status.HTTP_400_BAD_REQUEST
            return {
                'status': 'error',
                'message': "Некорректный формат user_uid"
            }

        # Преобразуем expires_at в datetime
        try:
            expires_at_datetime = datetime.fromisoformat(expires_at)

            # Проверяем, что временная зона указана как UTC (+00:00 или Z)
            if expires_at_datetime.tzinfo is None:
                response.status_code = status.HTTP_400_BAD_REQUEST
                return {
                    'status': 'error',
                    'message': "Требуется указать временную зону UTC",
                    'details': {
                        'expected_format': "YYYY-MM-DDTHH:MM:SS+00:00 или YYYY-MM-DDTHH:MM:SSZ"
                    }
                }

            # Приводим к UTC явно (на случай если указана другая зона)
            expires_at_utc = expires_at_datetime.astimezone(timezone.utc)
            
            # Проверяем что время действительно в UTC
            if expires_at_utc.tzinfo != timezone.utc:
                response.status_code = status.HTTP_400_BAD_REQUEST
                return {
                    'status': 'error',
                    'message': "Время должно быть в формате UTC",
                    'details': {
                        'received_timezone': str(expires_at_datetime.tzinfo)
                    }
                }

            # Сравниваем с текущим UTC временем
            now_utc = datetime.now(timezone.utc)

            if expires_at_utc <= now_utc:
                response.status_code = status.HTTP_400_BAD_REQUEST
                return {
                    'status': 'error',
                    'message': "Дата окончания должна быть в будущем",
                    'details': {
                        'current_time_utc': now_utc.isoformat(),
                        'provided_expires_at': expires_at_utc.isoformat()
                    }
                }
        except ValueError:
            response.status_code = status.HTTP_400_BAD_REQUEST
            return {
                'status': 'error',
                'message': "Некорректный формат даты",
                'details': {
                    'expected_format': "YYYY-MM-DDTHH:MM:SS"
                }
            }
        
        # Создаем запись о наказании
        penalty = await Penalty.create_penalty(
            db_session=db_session,
            user_uid=user.uid,
            penalty_type=penalty_type,
            expires_at=expires_at_datetime,
            issuer_uid=request.state.user['user_uid'],
            reason=reason,
        )

        return {
            "status": "ok",
            "message": "Наказание успешно назначено",
            "data": {
                "penalty_id": penalty.id,
                "user_uid": str(penalty.user_uid),
                "penalty_type": penalty.penalty_type.value,
                "issued_at": penalty.issued_at.isoformat(),
                "expires_at": penalty.expires_at.isoformat(),
                "issuer_uid": str(penalty.issuer_uid),
                "reason": penalty.reason,
            }
        }

    except Exception as e:
        response.status_code = status.HTTP_500_INTERNAL_SERVER_ERROR
        logger.error(f"Неожиданная ошибка при назначении наказания: {str(e)}", exc_info=True)
        return {
            'status': 'error',
            'message': "Internal server error"
        }

@get_session
async def delete_penalty(penalty_id: int, response: Response, db_session = None):
    try:
        response_data = await Penalty.delete_penalty(db_session, penalty_id)
        return response_data
    except HTTPException:
        response.status_code = status.HTTP_500_INTERNAL_SERVER_ERROR
        return {'status': 'error', 'message': 'Неожиданная ошибка'}

@get_session
async def get_users(
    response: Response, 
    db_session = None,
    page: int = 1,
    per_page: int = 10,
    search: Optional[str] = None,
    sort_by: str = "created_at",
    sort_dir: str = "desc",
    role_filter: Optional[str] = None,
    is_active: Optional[bool] = None,
    is_verified: Optional[bool] = None
):
    """ Получение списка пользователей с пагинацией, фильтрацией и сортировкой """
    try:
        users_data = await User.get_users(
            db_session=db_session,
            page=page,
            per_page=per_page,
            search=search,
            sort_by=sort_by,
            sort_dir=sort_dir,
            role_filter=role_filter,
            is_active=is_active,
            is_verified=is_verified
        )

        return {
            "status": "ok",
            "users": users_data['data'],
            "meta": {
                "total": users_data['meta']['total'],
                "page": page,
                "per_page": per_page,
                "total_pages": (users_data['meta']['total'] + per_page - 1) // per_page,
                "sort_by": sort_by,
                "sort_dir": sort_dir
            }
        }
    except Exception as e:
        logger.error(f"Error in get_users: {str(e)}")
        response.status_code = status.HTTP_500_INTERNAL_SERVER_ERROR
        return {
            "status": "error",
            "message": "Произошла ошибка при получении списка пользователей",
            "details": str(e)
        }
    #response.status_code = status.HTTP_200_OK #иной статус код в случае ошибок {'status': 'error', 'message': 'Произошла какая-то ошибка'}
    return {'status': 'ok', 'users': []}

@get_session
async def get_user_rooms(target_uid: UUID, db_session = None):
    rooms = await Room.get_rooms_by_owner(
        db=db_session,
        owner_uid=target_uid
    )

    return {'status': 'ok', "rooms": rooms}

@get_session
async def get_user_penalties(target_uid: UUID, db_session = None):
    penalties = await Penalty.get_user_penalties(
        db_session=db_session,
        user_uid=target_uid
    )

    return {'status': 'ok', "penalties": penalties}
