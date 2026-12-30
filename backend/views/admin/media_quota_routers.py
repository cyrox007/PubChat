"""Configuration only; this router does not enable upload or storage access."""
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Response
from pydantic import BaseModel, ConfigDict, StringConstraints, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from components.auth.permissions import require_admin
from components.media.quota_admin import read_admin_quota, update_admin_quota
from components.media.quota_service import MediaAccountUnavailable, QuotaNotConfigured
from database import Database

DecimalString = Annotated[str, StringConstraints(strict=True, pattern=r"^(0|[1-9][0-9]{0,18})$")]


class QuotaUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    limit_bytes: DecimalString | None
    expected_revision: DecimalString
    expected_default_revision: DecimalString

    @field_validator("limit_bytes", "expected_revision", "expected_default_revision")
    @classmethod
    def bounded_bigint(cls, value):
        if value is not None and int(value) > 2**63 - 1:
            raise ValueError("outside supported BIGINT")
        return value


def install(app: FastAPI) -> None:
    router = APIRouter(prefix="/admin/media-quota", tags=["admin-media-quota"])

    async def read(response, actor, db, target=None):
        response.headers["Cache-Control"] = "no-store"
        try:
            return await read_admin_quota(db, actor.uid, target)
        except MediaAccountUnavailable:
            raise HTTPException(404, detail={"error_type": "media_account_unavailable"})
        except QuotaNotConfigured:
            raise HTTPException(503, detail={"error_type": "media_quota_unavailable"})

    async def update(payload, response, actor, db, target=None):
        response.headers["Cache-Control"] = "no-store"
        try:
            data = await update_admin_quota(
                db, actor.uid, target, int(payload.limit_bytes) if payload.limit_bytes is not None else None,
                payload.expected_revision, payload.expected_default_revision,
            )
            await db.commit()
            return data
        except MediaAccountUnavailable:
            raise HTTPException(404, detail={"error_type": "media_account_unavailable"})
        except QuotaNotConfigured:
            raise HTTPException(503, detail={"error_type": "media_quota_unavailable"})

    @router.get("/default")
    async def read_default(response: Response, actor=Depends(require_admin), db: AsyncSession = Depends(Database.session_generator)):
        return {"status": "ok", "quota": await read(response, actor, db)}

    @router.patch("/default")
    async def update_default(payload: QuotaUpdate, response: Response, actor=Depends(require_admin), db: AsyncSession = Depends(Database.session_generator)):
        return {"status": "ok", "quota": await update(payload, response, actor, db)}

    @router.get("/accounts/{account_uid}")
    async def read_account(account_uid: UUID, response: Response, actor=Depends(require_admin), db: AsyncSession = Depends(Database.session_generator)):
        return {"status": "ok", "quota": await read(response, actor, db, account_uid)}

    @router.patch("/accounts/{account_uid}")
    async def update_account(account_uid: UUID, payload: QuotaUpdate, response: Response, actor=Depends(require_admin), db: AsyncSession = Depends(Database.session_generator)):
        return {"status": "ok", "quota": await update(payload, response, actor, db, account_uid)}

    app.include_router(router)
