from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from components.auth.permissions import require_admin
from components.identity.model import Account, Persona
from components.identity.schemas import PersonaUpdateRequest
from components.identity.service import update_primary_persona
from components.moderation.policy import assert_higher_authority
from components.user.model import User
from database import Database
from utils.logger import setup_logger
from views.admin.profile_helpers import build_admin_user_projection, resolve_admin_subject

logger = setup_logger(__name__)


class AdminPersonaFields(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    bio: str | None = Field(default=None, max_length=500)
    city: str | None = Field(default=None, max_length=100)
    country: str | None = Field(default=None, max_length=100)

    @model_validator(mode="after")
    def validate_changes(self):
        if not self.model_fields_set or ("display_name" in self.model_fields_set and not self.display_name):
            raise ValueError("nonempty changes and display name required")
        return self


class AdminUserUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    data: AdminPersonaFields


def install(app: FastAPI) -> None:
    router = APIRouter(prefix="/admin", tags=["admin-users"])

    @router.get("/users/{target_uid}/overview")
    async def user_overview(
        target_uid: UUID,
        actor: Account = Depends(require_admin),
        db: AsyncSession = Depends(Database.session_generator),
    ):
        user, account = await resolve_admin_subject(db, target_uid)
        return {"status": "ok", "user": await build_admin_user_projection(db, user, account, actor)}

    @router.put("/users/{target_uid}")
    async def update_user(
        target_uid: UUID,
        payload: AdminUserUpdateRequest,
        actor: Account = Depends(require_admin),
        db: AsyncSession = Depends(Database.session_generator),
    ):
        user, account = await resolve_admin_subject(db, target_uid, lock=True)
        if account is None:
            raise HTTPException(status_code=409, detail={"error_type": "admin_canonical_account_required"})
        await assert_higher_authority(db, actor.uid, account.uid)
        # Preserve Identity's canonical lock/write order: Account -> primary
        # Persona -> legacy User. Never mutate credentials, role or login handle.
        persona = (await db.execute(select(Persona).where(
            Persona.account_uid == account.uid, Persona.is_primary.is_(True),
        ).with_for_update())).scalar_one_or_none()
        if persona is None:
            raise HTTPException(status_code=404, detail={"error_type": "persona_not_found"})
        locked_user = (await db.execute(select(User).where(User.uid == user.uid).with_for_update().execution_options(populate_existing=True))).scalar_one()
        if locked_user.deleted_at is not None:
            raise HTTPException(status_code=404, detail={"error_type": "admin_user_not_found"})
        updates = payload.data.model_dump(exclude_unset=True)
        await update_primary_persona(db, account, PersonaUpdateRequest(**updates))
        logger.info("Admin persona metadata updated actor=%s target=%s fields=%s", actor.uid, account.uid, ",".join(sorted(updates)))
        return {"status": "ok", "user_uid": str(user.uid), "user": await build_admin_user_projection(db, user, account, actor)}

    app.include_router(router)
