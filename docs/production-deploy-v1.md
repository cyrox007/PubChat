# Production deploy v1

PubChat production deployment must not create an avoidable `502 Bad Gateway` window while the backend or SPA is being updated.

## Why the old restart path was unstable

The legacy deployment flow ran a single Uvicorn process and finished every deploy with `systemctl restart pubchat-backend`. During the stop/start gap nothing was listening on port `9000`, so nginx correctly returned `502` to normal API requests. The SPA could then lose its authenticated bootstrap and realtime sockets at the same time.

The legacy frontend step also let Vite rebuild the live `dist` directory in place. Vite clears its output directory before writing a new build, so static assets could briefly disappear while nginx was still serving the site.

## Production process model

`backend/run_server.py` now has two explicit modes:

- `DEBUG=True`: one reload-enabled development process;
- `DEBUG=False`: built-in Uvicorn multiprocess supervisor with at least two workers (`WEB_CONCURRENCY`, minimum `2`).

Production additionally uses `pubchat-backend.socket`. systemd, not the Python process, owns `127.0.0.1:9000` and passes the listening file descriptor to Uvicorn. The socket therefore remains bound while the Uvicorn supervisor is replaced after a crash/restart, so connections can queue in the kernel backlog instead of immediately failing with connection-refused/`502`.

The service exposes `ExecReload=/bin/kill -HUP $MAINPID`. For routine deployments Uvicorn receives `SIGHUP` and replaces workers one by one. Existing WebSocket clients connected to a replaced worker may reconnect through the normal Realtime v2 flow; unrelated HTTP traffic continues through the remaining worker. The persistent systemd socket is a second safety net around the supervisor itself.

## Health contract

- `GET /health/live` means an ASGI worker is alive and can answer HTTP.
- `GET /health/ready` checks PostgreSQL and, outside DEBUG, Redis. It returns `503` until the worker is dependency-ready.

The deploy script uses readiness as a gate before declaring success.

## One-time migration from the legacy service

After pulling the release containing this document, install the tracked service/socket units once:

```bash
cd /home/projects/pubchat
sudo bash ops/install-production-service.sh
```

The legacy process already owns port `9000`, so the installer performs one intentional stop while moving ownership of that port to `pubchat-backend.socket`, then starts the multiprocess service and waits for `/health/ready`. This is the final expected deploy-related listener interruption; subsequent routine deployments do not stop the listener.

The installer prints socket/service/log diagnostics on failure.

## Normal deploy

```bash
cd /home/projects/pubchat
bash ops/deploy.sh
```

The script performs, in order:

1. fast-forward source update;
2. Python dependency sync;
3. production security/Redis configuration preflight;
4. Alembic migration to head;
5. frontend build into `frontend/dist.next` while the current `dist` stays live;
6. publish new hashed/static files first and `index.html` last, retaining old hashed assets for already-open tabs;
7. verification that the systemd-owned socket is active and the service supports HUP reload;
8. rolling backend reload;
9. `/health/ready` gate;
10. nginx config validation and reload.

A failed build never clears the live SPA directory. A missing persistent socket causes deployment to stop before backend reload. A failed readiness gate does not report a successful deploy and prints service diagnostics.

## Client recovery

The SPA authenticated bootstrap retries transient network/`502`/`503`/`504` failures with bounded exponential backoff. This is a secondary safety net; it is not a substitute for the server deployment contract.

## Migration discipline

Rolling application workers can overlap briefly across code versions. Schema migrations used with this deploy path must therefore remain expand/contract compatible during the overlap window. Destructive contract steps belong in a later deployment after all old workers are gone.

## Operational invariant

A routine PubChat deploy must not deliberately take the HTTP listener down. The listener belongs to systemd, application workers are replaced with rolling reload, and a full supervisor restart is protected by socket activation. Direct manual teardown of both `pubchat-backend.service` and `pubchat-backend.socket` is reserved for incident recovery or deliberate infrastructure maintenance.

### Identity password rolling update / rollback gate

Before updating, inspect historical case collisions (`SELECT lower(handle), count(*) FROM personas GROUP BY lower(handle) HAVING count(*) > 1`); test populated restore copy and index build/write-lock duration, stop for conflicts, never rename identities automatically. Back up DB and retain tested restore.

1. Deploy dual-verifier build with PASSWORD_HASH_WRITE_SCHEME=bcrypt. This phase deliberately rejects new passwords beyond bcrypt's byte limit, rather than truncating. Confirm every process is updated and both existing bcrypt and any previously created bcrypt_sha256 users can log in.
2. Stage and verify rollback candidate also has the dual verifier. Only then activate PASSWORD_HASH_WRITE_SCHEME=bcrypt_sha256 in all workers and verify synthetic new/old accounts, both projections.
3. After activation do not revert to bcrypt-only binary; keep dual verifier when reverting app logic. Do not force rehash or reset stored credentials. If rollback cannot retain verifier stop release and use the previously staged dual-verifier build.
4. Production proxy/NAT and capacity checks require a separate release decision; no actual production change is part of this PR.


R18 capacity: with repository default 2 Uvicorn workers the auth executor bound is 4 active computations total / 16 waiting; for W workers 2W/8W. A conservative one-worker overlap is 2(W+1)/8(W+1). Graceful shutdown default 30s/min 5s. No production config inspected: before rollout verify actual worker count/CPU quota, observe rejected signup vs reserved login, worker retirement and readiness, keep rollback dual verifier. Do not increase workers or admission queue to mask saturation.


### R23 — контроль журналов при выпуске

Штатный отслеживаемый systemd unit использует `backend/run_server.py`, наследуемый FD=3, два worker по умолчанию и HUP. `build_server_options()` устанавливает фильтр HTTP access/WS handshakes в handlers Uvicorn и ограничения уровней протокольных логгеров; SQLAlchemy отдельно исключает параметры/row DEBUG. CI реальными процессами проверяет как production-подобный inherited socket с rolling restart, так и DEBUG reload; это не наблюдение установленного reverse proxy или журналов рабочего сервера. При подготовке выпуска отдельный [#189](https://github.com/cyrox007/PubChat/issues/189) должен проверить формат access/error logs Nginx/systemd, PostgreSQL/Redis, резервные копии, forwarders и срок/ACL хранения. Не использовать вывод реальных cookies, headers или токенов в диагностике. Откат только к dual-verifier, не менять hash и не сбрасывать пароль автоматически.

Первый профиль [R23/R24](https://github.com/cyrox007/PubChat/actions/runs/51273899529/job/158385018885) выполнен на `5b07484aa229ed59416c661a574e1d75bb7d7a89`. R14 same-runner 1/5/10/25/50 — ноль ошибок контрольных запросов, при 50 signup 7/43, event loop max 32,17→33,50 мс, readiness p95 44,82→46,59 мс, ACK 127,32→152,01 мс, Messenger read 106,84→108,28 мс, login 356,90→361,42 мс, PostgreSQL peak 3→3. Это лабораторная выборка по одному runner, не production SLO. Финальные SHA и повторный exact CI измерения — в PR #188; никакой настройки ресурсов не менялось.


### R25.1/R25.2 — измерения и rolling

Один реальный ConnectionResetError(104) в ходе HUP на f16c239c attempt1, targeted retry того же backend-кода PASS; граница сброса TCP/worker acceptance не установлена первичным логом. Ограниченная проверка current main/candidate unchanged inherited listener, HUP и graceful shutdown, отдельные safe phase logs при отказе. Не увеличивать timeout и не скрывать failed baseline; сравнение выполняется только на CI, Nginx и production environment отдельно (внешний аудит #189 не выполняется). Редкое прерывание соединения нельзя исключить по нескольким успешным лабораторным запускам.

R14/R25 профиль same runner, baseline и candidate, 3 независимых повторения на 1/5/10 и 5 на 25/50, aggregate raw latency p50/p95/p99/max/n; отдельные 201/503 и caps/wait/pool, 0 контрольных операций с ошибкой. Малые выборки Space/Messenger/login (по probe за trial) не являются устойчивым production SLA, все хвосты/неуспешные прогоны показаны в итоговом PR. Ресурсы сервера не меняются.
