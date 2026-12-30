"""Authenticated Account quota summary, no upload or storage access."""
from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request, Response
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from components.auth.middleware import auth_middle
from components.identity.service import active_identity_session
from components.media.quota_service import MediaAccountUnavailable, QuotaNotConfigured, get_quota_status
from components.moderation.account_access import assert_http_account_access
from database import Database


class QuotaSummary(BaseModel):
    # Decimal strings preserve BIGINT exactly in every JSON client.
    limit_bytes: str | None
    used_bytes: str
    reserved_bytes: str
    remaining_bytes: str


class QuotaResponse(BaseModel):
    status: str
    quota: QuotaSummary


def install(app: FastAPI) -> None:
    router = APIRouter(prefix="/media/v1", tags=["media-quota"])

    @router.get("/quota", response_model=QuotaResponse)
    async def own_quota(
        request: Request,
        response: Response,
        identity: dict = Depends(auth_middle),
        db: AsyncSession = Depends(Database.session_generator),
    ):
        no_store = {"Cache-Control": "no-store"}
        response.headers.update(no_store)
        try:
            # A new Account-only API requires a session-bound Identity v2 token.
            # No path/body/query field can select another Account or Persona.
            account_uid = UUID(identity["user_uid"])
            session_uid = UUID(identity.get("session_uid") or "")
        except (ValueError, TypeError, KeyError) as exc:
            raise HTTPException(401, detail={"error_type": "identity_session_required"}, headers=no_store) from exc
        try:
            quota = await get_quota_status(db, account_uid, active_only=True)
        except MediaAccountUnavailable as exc:
            raise HTTPException(403, detail={"error_type": "account_unavailable"}, headers=no_store) from exc
        except QuotaNotConfigured as exc:
            raise HTTPException(503, detail={"error_type": "media_quota_unavailable"}, headers=no_store) from exc
        # The ledger read can wait for an in-flight reservation or policy change.
        # Revalidate the authenticated session after the wait before disclosing
        # this snapshot. No new permission, session or storage mechanism.
        if not await active_identity_session(db, account_uid, session_uid):
            raise HTTPException(401, detail={"error_type": "session_revoked"}, headers=no_store)
        await assert_http_account_access(db, request, str(account_uid))
        return QuotaResponse(status="ok", quota=QuotaSummary(
            limit_bytes=str(quota.limit_bytes) if quota.limit_bytes is not None else None,
            used_bytes=str(quota.used_bytes),
            reserved_bytes=str(quota.reserved_bytes),
            remaining_bytes=str(quota.remaining_bytes),
        ))

    app.include_router(router)
