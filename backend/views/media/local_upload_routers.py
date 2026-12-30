"""Direct-loopback synthetic HTTP exposure of the existing private coordinator.

No public read/download/publish, no asset serving, no live database, no
production mode. Every route is absent unless the dedicated opt-in is valid.
"""
from __future__ import annotations

import asyncio
from ipaddress import ip_address
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StringConstraints, ValidationError
from starlette.requests import ClientDisconnect
from starlette.responses import JSONResponse

from components.auth.middleware import auth_middle
from components.media.asset_service import (
    AssetSessionUnavailable, AssetUnavailable, DECLARED_MIMES, LocalAssetUploads, MAX_LOCAL_BYTES,
)
from components.media.quota_service import (
    MediaAccountUnavailable, MediaQuotaError, QuotaExceeded, QuotaNotConfigured, ReservationConflict,
)
from components.message.e2ee_attachment import E2EE_ATTACHMENT_STORAGE_ROOT
from components.realtime import realtime_service
from services.media_storage import LocalMediaStorage, ObjectMetadata, StorageIntegrityError
from settings import config

_METADATA_CAP = 4096
_BODY_TIMEOUT = 15
_LOCAL_LEASE_SECONDS = 300
_NO_STORE = {"Cache-Control": "no-store"}
_PROXY_HEADERS = frozenset({
    "forwarded", "via", "x-real-ip", "x-client-ip", "true-client-ip",
    "cf-connecting-ip", "x-original-forwarded-for", "x-envoy-external-address",
})


class UploadIntent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_uid: UUID
    size_bytes: Annotated[StrictInt, Field(ge=1, le=MAX_LOCAL_BYTES)]
    sha256: Annotated[str, StringConstraints(strict=True, pattern=r"^[0-9a-f]{64}$")]
    purpose: Literal["post", "story", "reel"]
    declared_mime: Annotated[str, StringConstraints(strict=True, max_length=64)]


def _error(status: int, kind: str) -> HTTPException:
    return HTTPException(status, detail={"error_type": kind}, headers=_NO_STORE)


def _peer_is_local(request: Request) -> bool:
    # Uvicorn may be launched by something other than run_server.py. Do not
    # trust an IP rewritten by forwarded headers even in that case.
    if any(key.lower().startswith("x-forwarded-") or key.lower() in _PROXY_HEADERS
           for key in request.headers):
        return False
    try:
        if request.client is None or not ip_address(request.client.host).is_loopback:
            return False
        host = urlsplit("//" + request.headers.get("host", ""))
        if host.username is not None or host.password is not None or not config._local_upload_loopback(host.hostname):
            return False
        origin = request.headers.get("origin")
        if origin:
            parsed = urlsplit(origin)
            if parsed.scheme not in {"http", "https"} or not config._local_upload_loopback(parsed.hostname):
                return False
    except ValueError:
        return False
    return True


async def _local_session(request: Request) -> tuple[UUID, UUID]:
    if not _peer_is_local(request):
        raise _error(404, "local_upload_unavailable")
    identity = await auth_middle(request)
    try:
        return UUID(identity["user_uid"]), UUID(identity.get("session_uid") or "")
    except (ValueError, KeyError, TypeError) as exc:
        raise _error(401, "identity_session_required") from exc


async def _charge(account_uid: UUID, bucket: str, cost: int, limit: int, window: int) -> None:
    try:
        async with asyncio.timeout(2):
            allowed = await realtime_service.allow_cost(
                account_uid, bucket, cost, limit, window, require_distributed=True,
            )
    except Exception as exc:
        raise _error(503, "local_upload_rate_unavailable") from exc
    if not allowed:
        raise _error(429, "local_upload_rate_limited")


async def _admit_request(account_uid: UUID) -> None:
    # Separate request admission in addition to the existing Account byte
    # budget; malformed attempts and replay cannot flood metadata for free.
    await _charge(account_uid, "local-media-upload-requests", 1, 60, 60)


def _validate_headers(request: Request, cap: int, *, mime: str | None = None,
                      expected: int | None = None) -> int | None:
    if request.headers.get("content-encoding", "identity").lower() != "identity":
        raise _error(415, "local_upload_encoding_unsupported")
    if mime and request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != mime:
        raise _error(415, "local_upload_content_type")
    lengths = request.headers.getlist("content-length")
    if len(lengths) > 1 or (lengths and request.headers.get("transfer-encoding")):
        raise _error(400, "local_upload_length_invalid")
    if not lengths:
        return None
    raw = lengths[0]
    if not raw.isascii() or not raw.isdigit() or len(raw) > 12:
        raise _error(400, "local_upload_length_invalid")
    declared = int(raw)
    if declared > cap:
        raise _error(413, "local_upload_too_large")
    if expected is not None and declared != expected:
        raise _error(422, "local_upload_length_mismatch")
    return declared


async def _read_body(request: Request, cap: int, *, mime: str | None = None,
                     expected: int | None = None) -> bytes:
    declared = _validate_headers(request, cap, mime=mime, expected=expected)
    body = bytearray()
    try:
        async with asyncio.timeout(_BODY_TIMEOUT):
            async for chunk in request.stream():
                if len(chunk) > cap - len(body):
                    raise _error(413, "local_upload_too_large")
                body.extend(chunk)
    except TimeoutError as exc:
        raise _error(408, "local_upload_body_timeout") from exc
    except ClientDisconnect as exc:
        raise _error(400, "local_upload_body_incomplete") from exc
    if declared is not None and declared != len(body):
        raise _error(400, "local_upload_body_incomplete")
    # Actual short/mismatched bytes without misleading transport headers are
    # handled by the existing immutable coordinator and terminal refund.
    return bytes(body)


async def _operation(operation):
    try:
        return await operation
    except AssetSessionUnavailable as exc:
        raise _error(401, "local_upload_session_unavailable") from exc
    except MediaAccountUnavailable as exc:
        raise _error(403, "account_unavailable") from exc
    except (QuotaExceeded, QuotaNotConfigured) as exc:
        raise _error(507, "media_quota_unavailable") from exc
    except AssetUnavailable as exc:
        raise _error(404, "local_upload_unavailable") from exc
    except ReservationConflict as exc:
        raise _error(409, "local_upload_conflict") from exc
    except (OSError, StorageIntegrityError, MediaQuotaError) as exc:
        raise _error(503, "local_upload_storage_unavailable") from exc
    except ValueError as exc:
        raise _error(422, "local_upload_invalid") from exc
    except HTTPException as exc:
        # Preserve the existing authorized restriction explanation, but do
        # not allow a private capability response to be cached.
        raise HTTPException(exc.status_code, detail=exc.detail, headers={**(exc.headers or {}), **_NO_STORE}) from exc


def _result(asset, *, discarded_error=False) -> JSONResponse:
    failed = discarded_error and asset.status == "discarded"
    data = {
        "status": "bad" if failed else "ok",
        "asset": {
            "uid": str(asset.uid),
            "status": asset.status,
            "reservation_status": asset.reservation_status,
            "expires_at": asset.expires_at.isoformat(),
        },
    }
    if failed:
        data["error_type"] = "local_upload_discarded"
    return JSONResponse(data, status_code=409 if failed else 200, headers=_NO_STORE)


def install(app: FastAPI) -> None:
    if not config.LOCAL_MEDIA_UPLOAD_API_ENABLED:
        return
    config.ensure_local_media_upload_settings()
    storage = LocalMediaStorage(Path(config.LOCAL_MEDIA_UPLOAD_ROOT))
    storage.ensure_disjoint(Path.cwd(), E2EE_ATTACHMENT_STORAGE_ROOT)
    # Existing coordinator additionally validates all static/public/moderation
    # roots; private E2EE storage is explicitly excluded above.
    uploads = LocalAssetUploads(storage, enabled=True)
    router = APIRouter(prefix="/media/v1/local-uploads", tags=["local-media-test-only"])
    bodies = asyncio.Semaphore(2)  # two bounded 8 MiB buffers + conversion; no unbounded queue

    @router.post("")
    async def begin(request: Request, identity=Depends(_local_session)):
        account_uid, session_uid = identity
        await _admit_request(account_uid)
        raw = await _read_body(request, _METADATA_CAP, mime="application/json")
        try:
            payload = UploadIntent.model_validate_json(raw)
            if payload.declared_mime not in DECLARED_MIMES:
                raise ValueError("invalid MIME")
            expected = ObjectMetadata(payload.size_bytes, payload.sha256)
        except (ValidationError, ValueError) as exc:
            raise _error(422, "local_upload_invalid_metadata") from exc
        return _result(await _operation(uploads.begin(
            account_uid, payload.request_uid, expected,
            purpose=payload.purpose, declared_mime=payload.declared_mime,
            ttl_seconds=_LOCAL_LEASE_SECONDS, session_uid=session_uid,
        )))

    @router.put("/{request_uid}")
    async def complete(request_uid: UUID, request: Request, identity=Depends(_local_session)):
        account_uid, session_uid = identity
        await _admit_request(account_uid)
        expected = await _operation(uploads.expected_size(account_uid, request_uid, session_uid=session_uid))
        if not 1 <= expected <= MAX_LOCAL_BYTES:
            raise _error(503, "local_upload_unavailable")
        _validate_headers(request, expected, mime="application/octet-stream", expected=expected)
        await _charge(account_uid, "media-upload-bytes", expected,
                      config.MEDIA_UPLOAD_RATE_LIMIT_BYTES, config.MEDIA_UPLOAD_RATE_WINDOW_SECONDS)
        try:
            async with asyncio.timeout(1):
                await bodies.acquire()
        except TimeoutError as exc:
            raise _error(429, "local_upload_busy") from exc
        try:
            data = await _read_body(request, expected, mime="application/octet-stream", expected=expected)
            result = await _operation(uploads.complete(account_uid, request_uid, data, session_uid=session_uid))
            return _result(result, discarded_error=True)
        finally:
            bodies.release()

    @router.post("/{request_uid}/abort")
    async def abort(request_uid: UUID, request: Request, identity=Depends(_local_session)):
        account_uid, session_uid = identity
        await _admit_request(account_uid)
        await _read_body(request, 0)
        return _result(await _operation(uploads.abort(account_uid, request_uid, session_uid=session_uid)))

    app.include_router(router)
