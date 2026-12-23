# Безопасность и приватность PubChat

## Модель доверия

Backend является единственным источником решения о доступе. Проверки во Vue нужны для UX, но не заменяют server-side authorization.

## Сессии

- access JWT короткоживущий и хранится browser SPA только в памяти;
- refresh session использует HttpOnly cookie;
- refresh token material хранится server-side в hashed representation;
- access/refresh/CSRF secrets разные и не короче 32 символов;
- bearer/token material не должен попадать в application logs.

## WebSocket

JWT не передаётся в path/query. Authenticated HTTP выдаёт короткоживущий one-time scoped ticket, который отправляется первым WebSocket frame и consume-ится один раз.

## CSRF и CORS

Cookie-based state-changing HTTP flows используют CSRF protection. `FRONTEND_URL` задаёт разрешённые origins. Production должен использовать HTTPS.

## Account и Persona

Security/trust/lifecycle принадлежат Account. Persona — публичная projection. Публичный API не должен отдавать credential, password hash, private email/phone или внутренние moderation fields.

## Privacy

Profile discovery/direct access и appearance используют одинаковую privacy boundary. Location показывается только при consent. DM policy применяется server-side.

## Block

Block — Account-level и проверяется в обе стороны. Любая новая social surface должна отдельно проверить, не создаёт ли она обход block. Это относится к profiles, DM, discovery, Conversation Rounds, support/gifts и будущим recommendations.

## Spaces

Space role scoped конкретным Space. Owner/moderator не получает platform authority. Private Space — invite-only. WebSocket ticket для Space зависит от canonical active membership/restriction.

## Moderation

Reports приватны. Значимое action имеет reason/state и, где предусмотрено, appeal. Original decision maker не должен подтверждать собственную апелляцию. Ограничение доступа не оформляется игровой/тюремной метафорой.

## Notifications

Reminder preference и notification inbox принадлежат Account. Нет cross-account list/read API. Manager Space не видит, кто включил личное напоминание. Notification context не является authorization token и не обходит membership/visibility.

## Creator support / gifts

Support — отдельная social surface и повторно применяет основные privacy/authorization boundaries.

- Persona gift требует доступность профиля для viewer и отсутствие Account-level block в обе стороны;
- Persona support выключен по умолчанию и включается владельцем;
- Space support выключен по умолчанию и включается scoped manager;
- отправка Space gift требует актуальное active membership;
- публичный shelf содержит только aggregated gift/count и не раскрывает sender/message/timestamp;
- Persona received history доступна только владельцу Account;
- Space received history доступна только scoped owner/moderator;
- support ledger не имеет public PATCH/DELETE endpoints;
- snapshot labels в ledger являются историческими данными и не должны использоваться как live authorization source;
- gift/entitlement не даёт trust, permission, moderation authority или discovery boost;
- writable support DTO не содержит payment/currency/balance/rank/power fields;
- до появления реальных платежей отсутствуют provider secrets, checkout sessions, wallet/balance и refund/chargeback flows.

Если позже добавятся реальные payments, потребуется отдельная financial threat model: provider webhook authenticity, idempotency, replay protection, fraud/abuse limits, refund/chargeback lifecycle, payout boundary, auditability и separation между financial state и social authority.

## Moderation / report / appeal projections

Checkpoint `0.6.29-alpha.1` разделяет внутренние moderation records и user-facing представления.

Reporter-facing report history может возвращать идентификатор **того объекта, на который пользователь сам пожаловался**, но не должен через Account linkage раскрывать:

- другую/primary Persona того же target Account;
- target Account UID;
- queue priority;
- moderator assignment;
- internal resolution taxonomy.

Target-facing restriction history содержит только то, что нужно для понимания и апелляции решения: capability, scope, public explanation, status и timing. Moderator actor UID, target Account UID, report linkage, internal reason code, origin и authority metadata остаются internal.

Moderator queue/target lookup использует отдельные internal projections; это intentional privileged surface, а не переиспользование public response.

Регрессионный PostgreSQL test использует две Persona одного target Account и проверяет, что жалоба на одну Persona не раскрывает другую Persona через moderation API.

Подробности: [`moderation-privacy-v1.md`](moderation-privacy-v1.md).

## Файлы

Checkpoint `0.6.28-alpha.1` закрывает базовый upload/media security review для текущих поддерживаемых типов:

- сервер использует явный MIME allowlist и не сохраняет unknown/SVG/HTML/legacy Office/archive payloads;
- лимиты считаются по реально decoded/streamed bytes, а не по client-declared size;
- поддерживаемые raster/audio/video/PDF/OOXML типы проходят magic/signature validation;
- DOCX/XLSX дополнительно проверяются как ожидаемый Office ZIP container;
- публичные writes atomic, UUID-named и path-confined; partial files удаляются при ошибке;
- Messenger и Space attachments используют общий validated pipeline;
- per-message file-count/byte caps применяются all-or-nothing;
- Account-level media volume ограничивается distributed Redis weighted limiter;
- raw `data:` payload не сохраняется в Messenger metadata;
- avatar upload ограничен raster image types;
- `/uploads` отдаётся с `nosniff`, sandbox CSP и same-origin resource policy; документы force-download.

Подробный контракт: [`upload-media-security-v1.md`](upload-media-security-v1.md).

Открытый security scope: malware scanning/CDR для более широких document/archive типов, object/shared storage migration и production public-URL/CDN policy. До появления такого pipeline опасные/непроверяемые типы должны оставаться запрещёнными, а не приниматься как opaque binary.

## Security review для нового feature

Проверить:

1. Можно ли подставить чужой Account UID и изменить его состояние?
2. Есть ли mass assignment?
3. Не раскрывает ли `404/403` или metadata существование private ресурса?
4. Учитывается ли Account-level block?
5. Проверяется ли Space membership/role server-side?
6. Нужен ли DB constraint против race?
7. Может ли retry создать duplicate durable state?
8. Не попадает ли secret в URL/log/localStorage?
9. Не даёт ли cosmetic/payment field authority/trust/discovery boost?
10. Не позволяет ли новая Persona обойти Account restriction?
11. Не раскрывает ли aggregate/history API sender identity или private message неавторизованному viewer?
12. Не используется ли historical snapshot как live permission/identity proof?

## До beta обязательно

- production-like session/cookie/CSRF review;
- ✅ upload/media baseline для текущего allowlist; ⏳ malware/CDR + shared/object storage policy;
- PostgreSQL/Redis integration tests;
- privacy side-channel review;
- dependency/security scan policy;
- observability без credential leakage;
- financial/security review до первого real-money flow;
- отсутствие известных P0/P1 security blockers.

Уязвимости не следует публиковать как exploit instructions в открытом issue до определения процесса responsible disclosure; отдельная security policy будет добавлена перед публичным beta launch.


## R22 — безопасные эксплуатационные журналы

Не записывать пароль/хеш, JWT/access/refresh/session bearer, CSRF, Cookie/Set-Cookie, Authorization, WS tickets/resume tokens, Redis/DB credentials и recovery/confirmation material ни в INFO/DEBUG, ни в тексты исключений. Для auth/HTTP/DB/Redis/WS-boundary ошибок сохраняются категория, тип исключения и ограниченный список имён функций/номеров строк без текста исключения, локальных переменных или payload. SQLAlchemy: echo=False, hide_parameters=True, engine/pool WARNING (DEBUG rows тоже чувствительны). Штатный run_server удаляет query string из HTTP access/WS handshake logs, запрещает ASGI/WS protocol debug, сохраняет path/status; token в URL по контракту запрещён. Успешные действия могут содержать внутренний идентификатор аккаунта/устройства, но не credential. Существующие автономные transport diagnostics используют только синтетический invalid ticket и тип ошибки.

Исторический R19 обнаружил прямо логируемые refresh tokens; наличие, период и доступность реальных production записей не установлены. Отдельная эксплуатационная проверка и возможные действия только по согласованию владельца: [#189](https://github.com/cyrox007/PubChat/issues/189). Не удалять журналы или отзывать сессии автоматически и не выводить реальные значения. Текущий технический обзор не является полным аудитом всех внешних сборщиков и production-конфигураций.

PostgreSQL server logs/Reverse proxy/external collectors are outside application logger capture. Database error DETAIL can contain constraint values (CI PostgreSQL service shows synthetic duplicate-key details), even if SQLAlchemy hides bind parameters. Production DB log verbosity/parameter logging, proxy log formats and collectors must be audited separately under #189. This run proves application logs on synthetic auth scenarios, not absence from external production logs.


### R23 — реальный транспорт и граница доказательства

CI-профиль `PUBCHAT_R23_TRANSPORT_INTEGRATION=1` запускает изолированный PubChat через Uvicorn с настоящим `build_server_options()`, PostgreSQL/Redis CI, настоящий HTTP/WS и синтетические данные. Production-подобный режим использует два worker, наследуемый listener и SIGHUP, DEBUG — штатный reload. CI-only расширение для контролируемых исключений недоступно из `app:app` и требует отдельного guard и БД `chat_ci`. Проверяются transport access/error/WS, некорректный JWT/refresh, настоящий realtime ticket и невалидные frames/upgrade, вложенные исключения, реальные ошибки драйверов PostgreSQL/Redis, консоль и файловые журналы дочерних процессов. Тест сравнивает содержимое с созданными секретами, не печатая сами секреты. Сохраняются безопасный маршрут, HTTP-статус, тип исключения и место возникновения в обработанных application errors.

Этот тест не заменяет проверку логов systemd/journal, Nginx (например, `$request`/`$request_uri` против безопасного `$uri`), внешних сборщиков и самого PostgreSQL/Redis на production. Не изменять или удалять такие журналы, ключи или сессии без отдельного разрешения; все исторические риски и конфигурация внешних слоёв остаются в [#189](https://github.com/cyrox007/PubChat/issues/189).

Результат первого изолированного прогона R23 на `5b07484aa229ed59416c661a574e1d75bb7d7a89`: [backend CI](https://github.com/cyrox007/PubChat/actions/runs/51273899529/job/158385018885) — PASS, production-подобный режим проверил 88 синтетических значений, DEBUG — 39; консоль + app.log, две исходные и две замещающие worker PID, HTTP/WS и реальные ошибки PostgreSQL/Redis. Проверяемые секреты не обнаружены. Это не результат просмотра production.


### R25.7 — повторная настройка логгеров

Первоначальная повторная инициализация `setup_logger` одного имени добавляла вторую console/file пару, а propagation давал дополнительную запись в root. Настройка пары идемпотентна, сохраняет формат/уровень/два направления, исключает повторный root propagation. Uvicorn transport handlers и SafeTransportLogFilter остаются в штатной конфигурации; при каждом обновлении Uvicorn, websocket/protocol ASGI/HTTP dependencies **обязательно повторить реальный R23 профиль** (DEBUG, multiworker/HUP, HTTP/WS реальный ticket, синтетические исключения, capture console/application files) до выпуска. Нельзя считать старые LogRecord shapes универсальными для новых версий библиотек. Root-independent capture теста R22 охватывает application loggers с собственной парой. #189 внешние/исторические журналы отдельно.
