from fastapi import APIRouter, FastAPI, Response, status
from settings import config

from utils.version import PROJECT_VERSION_INFO
from views.service import handlers, health


def install(app: FastAPI):
    router = APIRouter()

    router.add_api_route(
        '/health',
        methods=['GET'],
        status_code=status.HTTP_200_OK,
        endpoint=handlers.get_server
    )
    router.add_api_route(
        '/health/live',
        methods=['GET'],
        status_code=status.HTTP_200_OK,
        endpoint=health.liveness,
    )
    router.add_api_route(
        '/health/ready',
        methods=['GET'],
        endpoint=health.readiness,
    )
    router.add_api_route(
        '/refresh',
        methods=['GET'],
        status_code=status.HTTP_200_OK,
        endpoint=handlers.refresh_tokens
    )
    router.add_api_route(
        '/service/check-token',
        methods=['GET'],
        status_code=status.HTTP_200_OK,
        endpoint=handlers.check_token
    )

    @router.get('/service/version', status_code=status.HTTP_200_OK)
    async def project_version(response: Response):
        response.headers['Cache-Control'] = 'no-store'
        return {"status": "ok", **PROJECT_VERSION_INFO,
                "registration_policy": {"max_characters": 128,
                    "max_utf8_bytes": 72 if config.PASSWORD_HASH_WRITE_SCHEME == 'bcrypt' else None}}

    app.include_router(router)
