import asyncio
import os
from copy import deepcopy

import uvicorn
from uvicorn.config import LOGGING_CONFIG
from uvicorn.supervisors import Multiprocess

from settings import config


def build_server_options() -> dict:
    """Return development or production-safe Uvicorn options.

    Development binds its own TCP socket and uses WatchFiles reload. Production
    prefers a socket inherited from systemd, so the listener remains available
    even while the Uvicorn supervisor itself is restarted. The production
    supervisor still keeps at least two workers for rolling SIGHUP reloads.
    """
    # Default Uvicorn access/WS handshakes include the complete query string.
    # Protocol DEBUG traces may include full ASGI messages and headers.
    log_config = deepcopy(LOGGING_CONFIG)
    log_config['filters'] = {'safe_transport': {'()': 'utils.logger.SafeTransportLogFilter'}}
    for handler in ('default', 'access'):
        log_config['handlers'][handler]['filters'] = ['safe_transport']
    for name in ('uvicorn.asgi', 'websockets', 'sqlalchemy.engine', 'sqlalchemy.pool', 'redis'):
        log_config['loggers'][name] = {'level': 'WARNING'}
    options = {
        'log_config': log_config,
        "proxy_headers": True,
        "ws_max_size": 16 * 1024 * 1024,  # Existing Uvicorn 0.34.0 default; frontend wire budget.
        "forwarded_allow_ips": os.getenv("FORWARDED_ALLOW_IPS", "127.0.0.1"),
    }

    if config.DEBUG:
        options.update(
            host=os.getenv("SERVER_HOST", "0.0.0.0"),
            port=int(os.getenv("PORT", config.SERVER_PORT)),
            reload=True,
        )
        return options

    config.ensure_security_settings()

    inherited_fd = os.getenv("UVICORN_FD")
    if inherited_fd:
        options["fd"] = int(inherited_fd)
    else:
        # Direct binding remains supported for local/CI production-semantic
        # rehearsals that are not launched by systemd socket activation.
        options.update(
            host=os.getenv("SERVER_HOST", "0.0.0.0"),
            port=int(os.getenv("PORT", config.SERVER_PORT)),
        )

    options.update(
        workers=max(2, int(os.getenv("WEB_CONCURRENCY", "2"))),
        timeout_graceful_shutdown=max(
            5,
            int(os.getenv("UVICORN_GRACEFUL_SHUTDOWN_SECONDS", "30")),
        ),
    )
    return options


# On the local proxy-to-worker transport, an already accepted socket can have
# request bytes queued while Uvicorn starts shutdown. Stop accepting immediately,
# but let that bounded group of connections parse the pending bytes before the
# normal upstream connection/task/lifespan shutdown. This is not a request retry.
_ACCEPTED_CONNECTION_DRAIN_SECONDS = 0.05


class DrainAwareServer(uvicorn.Server):
    async def shutdown(self, sockets=None):
        if not self.force_exit:
            for server in self.servers:
                server.close()
            await asyncio.sleep(_ACCEPTED_CONNECTION_DRAIN_SECONDS)
        await super().shutdown(sockets=sockets)


def run_app(app: str) -> None:
    options = build_server_options()
    if options.get("reload"):
        uvicorn.run(app, **options)
        return
    # Preserve Uvicorn's ordinary multiprocess supervisor and shared listening
    # socket; only its worker shutdown is specialized. Production always has
    # at least two workers by build_server_options().
    server_config = uvicorn.Config(app, **options)
    server = DrainAwareServer(config=server_config)
    with server_config.bind_socket() as listener:
        try:
            Multiprocess(server_config, target=server.run, sockets=[listener]).run()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    run_app("app:app")
