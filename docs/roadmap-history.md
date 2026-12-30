# История этапов PubChat до 0.6.30-alpha.1

[Актуальная очередь](roadmap.md) · [Состояние клиентов](cross-client-delivery-status.md) · [История версий](../CHANGELOG.md)

Архив исходных записей из [дорожной карты на 7abf4420](https://github.com/cyrox007/PubChat/blob/7abf442030ca62285a77208f0d5566ac378e7e54/docs/roadmap.md). Записи расположены по версиям. Слова «осталось», «следующий» и сведения о проверках относятся к моменту соответствующего изменения. Более поздние решения об адресных уведомлениях из пространств и о модерации отражены в актуальной матрице.

### Stage 1 — Foundation & Security ✅ `0.1.0-alpha.1`
Security baseline, server-side RBAC, legacy exposure fixes и CI.

### Stage 2 — Identity v2 ✅ `0.2.0-alpha.1`
Account/Persona/Credential/IdentitySession, privacy, relationships и Persona-first SPA shell.

### Stage 3 — Realtime v2 ✅ `0.3.0-alpha.1`
One-time WebSocket tickets, Redis pub/sub/presence, heartbeat/reconnect, rate limits/idempotency.

### Stage 4 — Living Spaces & Social Core ✅ `0.4.0-alpha.1`
Spaces/memberships/scoped roles, social graph, invitations, Rules/Events/History и moderation/appeals foundation.

### Stage 5.1–5.6 ✅ `0.5.0-alpha.1` → `0.5.5-alpha.1`
Product identity/Activities, earned engagement, occurrences/reminders, cosmetic support, organic discovery и installable PWA/external reminder-worker baseline.

### Stage 6 checkpoint 1 — PostgreSQL migration baseline ✅ `0.6.0-alpha.1`
PostgreSQL 16 clean historical migration, schema-drift gate, synthetic legacy rehearsal и standalone ORM registry.

### Stage 6 checkpoint 2 — PostgreSQL recovery ✅ `0.6.1-alpha.1`
Portable dump/restore в отдельную DB с повторными Alembic/schema/data assertions.

### Stage 6 checkpoint 3 — Redis realtime ✅ `0.6.2-alpha.1`
Distributed tickets/TTL, presence, rate-limit, idempotency и cross-instance pub/sub при production semantics.

### Stage 6 checkpoint 4 — Redis restart recovery ✅ `0.6.3-alpha.1`
Real Redis outage/restart; production fail-closed; те же service objects восстанавливают commands/PubSub без process restart.

### Stage 6 checkpoint 5 — Multi-process WebSocket ✅ `0.6.4-alpha.1`
Два реальных Uvicorn process, shared Redis presence/pubsub, rolling worker restart и reconnect с новым one-time ticket.

### Stage 6 checkpoint 6 — Bounded backpressure ✅ `0.6.5-alpha.1`
Per-socket bounded outbound queue, ordering, non-blocking fan-out, queue/send-timeout slow-consumer isolation.

### Stage 6 stabilization patch ✅ `0.6.5-alpha.2`
Persistent systemd-owned listener, health-gated rolling deploy, staged SPA publish и messaging UX density pass.

### Stage 6 checkpoint 7 — Redis Sentinel failover/capacity ✅ `0.6.6-alpha.1`
Direct/Sentinel topology abstraction, real master+replica+3-Sentinel promotion rehearsal, same-service ticket/PubSub recovery и bounded concurrency до/после promotion.

### Stage 6 checkpoint 8 — Message notification policy / active context ✅ `0.6.7-alpha.1`
- account-level Messenger/Space in-app/sound preferences и opt-in flags external adapters;
- Redis connection-scoped Messenger active context с TTL/heartbeat; Space active context через distributed room presence;
- duplicate toast/sound suppression, когда получатель уже смотрит тот же context, без изменения authorization;
- offline external re-engagement только для Messenger по opt-in; offline Space chat никогда не создаёт background notification pressure;
- Space alert fan-out проходит active-membership и Account-block boundaries;
- единая SPA surface для Messenger/Space alerts с существующими private/chat sounds;
- Alembic migration + preference API + deterministic policy/active-context tests.

### Stage 6 checkpoint 9 — Durable unread-Messenger email delivery ✅ `0.6.8-alpha.1`
- durable privacy-minimal external delivery ledger без private message body и destination email;
- scheduled inactivity/cooldown/dedupe candidate worker только для opt-in Messenger re-engagement;
- current online presence, verified email, unread state и Account block/privacy повторно проверяются непосредственно перед delivery;
- новые DM не обходят Account-level email cooldown;
- SMTP provider поддерживает STARTTLS/implicit SSL, stable Message-ID и privacy-safe aggregate template;
- retryable/terminal provider failures разделены, retries используют bounded exponential backoff;
- delivery records claim-ятся через `FOR UPDATE SKIP LOCKED` + expiring lease; expired claim recoverable после crash;
- worker берёт по одному delivery claim непосредственно перед network send, чтобы batch не создавал преждевременный lease expiry;
- systemd oneshot/timer и installer выносят scheduler из FastAPI worker lifecycle;
- PostgreSQL integration test фиксирует concurrent disjoint claims + expired-lease recovery;
- legacy Messenger/Space User UID явно сопоставляется с Account через `legacy_user_uid`, Account block/privacy не смешивается с legacy identity.

### Stage 6 checkpoint 10 — Web Push / PWA Messenger delivery ✅ `0.6.9-alpha.1`
- Account-owned per-device PushSubscription model с endpoint fingerprinting и explicit register/status/remove lifecycle;
- VAPID provider: private key backend-only, SPA получает только public key/capability;
- browser notification permission запрашивается только после явного user gesture и никогда не появляется на bootstrap;
- offline Web Push queue создаётся только для Messenger; offline Space chat по-прежнему не создаёт external re-engagement pressure;
- privacy-minimal push payload не содержит private message body или sender identity и открывает только same-origin Messenger route;
- Redis presence, opt-in, unread state и Account block/privacy повторно проверяются перед provider send;
- общий `external_delivery_ledger` используется для Web Push с per-conversation cooldown/dedupe, `FOR UPDATE SKIP LOCKED`, expiring lease и bounded retry/backoff;
- terminal provider responses `404/410` удаляют протухшие subscriptions;
- отдельный systemd worker/timer выносит delivery из Uvicorn lifecycle;
- service worker получил push/click flow без расширения static-only cache boundary;
- logout/session teardown отвязывает local push subscription best-effort для shared-browser safety;
- Notifications UI получил email/Web Push controls; deterministic provider/privacy/PWA guards закреплены в CI.

### Stage 6.8 checkpoint 1 — Trust & Safety foundation ✅ `0.6.10-alpha.1`
- platform report intake отделён от Space-local moderation и поддерживает Persona, Messenger message и Space message reports;
- server-owned priority, duplicate/rate guard, moderator queue claim/release и privacy-bounded evidence access;
- append-only audit trail и target-visible public explanation;
- platform role authority hierarchy (`user=0`, `moderator=50`, `admin=100`) + explicit moderation permissions;
- durable Account-level capability restrictions со scope, temporary/permanent duration, revoke history и authority snapshots;
- server-side enforcement для Messenger/Space chat, media upload, Space create/join/invite, Persona edit и organic discovery publication;
- independent platform restriction appeal queue с overturn/revoke semantics;
- moderator UX для triage/evidence/restrictions/appeals;
- AI-copilot boundary закреплён: AI помогает, но не является punitive authority.

### Stage 6.8 checkpoint 2 — Full Account suspension ✅ `0.6.11-alpha.1`
- `account.access` доступен только platform-wide и требует elevated permission + strict authority hierarchy;
- выдача suspension отзывает существующие Identity v2 sessions и legacy device sessions;
- stateless access JWT не обходит санкцию: authenticated HTTP requests перепроверяют durable PostgreSQL restriction;
- login/refresh поддерживают deliberately restricted session, чтобы пользователь видел причину и мог подать appeal;
- минимальный разрешённый контур под suspension: identity bootstrap, собственное restriction state, appeal creation/history и logout;
- realtime ticket re-check после consume закрывает гонку «ticket получен перед suspension»;
- distributed account-control disconnect закрывает уже открытые Messenger/Space WebSocket connections во всех workers;
- SPA переводит suspended Account в restricted Safety Center с причиной, сроком, appeal state и logout;
- revoke/expiry не оживляет ранее отозванную session: требуется нормальная повторная аутентификация;
- PostgreSQL integration и contract tests фиксируют session/HTTP/realtime/scope semantics.

### Stage 6.8 checkpoint 3 — Moderation permission hierarchy ✅ `0.6.12-alpha.1`
- platform queue access отделён от authority выдавать санкции: добавлены `moderation.platform.restrict`, `moderation.platform.revoke` и `moderation.platform.appeal.review`;
- обычный moderator может выдавать и снимать только те restrictions, для которых у него есть соответствующий action permission и достаточный authority;
- permanent restriction и `account.access` сохраняют отдельные elevated permissions и не становятся доступны только из-за высокого role level;
- direct revoke требует revoke permission, authority выше target и authority не ниже snapshot исходного actor, поэтому peer moderator не может отменить решение более сильного admin;
- appeal reviewer требует отдельного review permission плюс authority/sensitivity checks; independent-review discovery учитывает только реально eligible reviewers;
- action endpoints используют specific dependencies вместо общего `moderation.platform.manage`, а capability discovery возвращает только реально доступные текущему actor действия;
- Alembic migration синхронизирует permission sequence после исторического explicit-ID seed и раздаёт новые permissions базовым moderator/admin roles;
- PostgreSQL integration фиксирует manage-only custom role denial, peer revoke, запрет override admin sanction, elevated permanent/account-access path и отдельный appeal-review permission.

### Stage 6.8 checkpoint 4 — Moderation AI copilot ✅ `0.6.13-alpha.1`
- provider-neutral advisory AI layer отделён от punitive moderation authority;
- отдельный `moderation.platform.ai.assess` permission ограничивает доступ к provider-backed assessment;
- AI работает только по claimed report и получает privacy-minimal evidence envelope без Account identifiers, unrelated dialog history и attachment URLs;
- свободный reporter description не отправляется внешнему provider, чтобы не расширять PII surface сверх пожалованного объекта;
- AI может рекомендовать только `none` или bounded temporary restriction; `account.access`, permanent sanction, revoke и appeal decision запрещены контрактом;
- durable recommendation хранит structured summary/severity/confidence/rationale и human outcome, но не raw prompts/responses/chain-of-thought;
- assessment budget на report ограничивает provider-cost amplification;
- moderator UI позволяет принять suggestion как черновик, взять за основу с изменением или отклонить; реальная санкция проходит обычный hierarchy/permission enforcement;
- provider/schema/privacy/persistence/audit boundaries покрыты deterministic и PostgreSQL integration tests.

### Stage 6.8 checkpoint 5 — Anti-spam / raid abuse signals ✅ `0.6.14-alpha.1`
- durable privacy-minimal behavioral signal ledger хранит counters/window/threshold evidence без message body, private transcript и attachment URLs;
- Messenger и Space realtime rate-limit pressure создают deduped advisory signals;
- Messenger distinct-recipient burst выявляет массовые DM-контакты в bounded window;
- Space invitation distinct-recipient burst выявляет invite-spam pressure;
- все thresholds и windows конфигурируемые и имеют безопасные нижние/верхние границы;
- moderator UI получил отдельную очередь signal evidence со статусами open/reviewed/dismissed;
- сигнал сам по себе не создаёт restriction, не меняет authority и не является автоматическим verdict;
- PostgreSQL integration закрепляет durable dedupe/upsert и отсутствие punitive side effects.

### Stage 6.8 checkpoint 6 — Reported media moderation ✅ `0.6.15-alpha.1`
- отдельный `moderation.platform.media.manage` permission и hierarchy checks;
- durable reversible quarantine/restore/remove state для пожалованных локальных attachments;
- private evidence storage вне публичного `/uploads` tree и path-confinement;
- cross-filesystem move/rollback semantics;
- moderator UI controls и PostgreSQL/filesystem integration coverage;
- AI/automation не получают punitive media authority;
- автоматическое deletion evidence отложено до формализованной retention policy.

### Stage 6.8 checkpoint 7 — Trust & Safety operations ✅ `0.6.16-alpha.1`
- aggregate queue/decision/appeal/AI/signal/restriction metrics без пользовательского содержимого и identifiers;
- moderator operations dashboard и policy status;
- incident rehearsal matrix, включая concurrent claim, AI outage, appeal overturn, account.access и media workflow;
- default-off protective holds: ≥2 high/critical signal buckets, 5–15 минут, только Messenger send / invitations;
- privileged Accounts и sensitive capabilities исключены;
- per-Account serialization исключает duplicate auto-holds при concurrent detectors;
- functional exact-head CI #579 green до release sync.
- осталось отдельно: private moderation evidence retention/secure expiry и production calibration до enablement automation.

### Stage 6.8 checkpoint 8 — Private moderation evidence retention ✅ `0.6.17-alpha.1`
- durable `retention_due_at` / `purged_at` lifecycle для removed reported-media evidence;
- configurable 90-day baseline (bounded 7–365 days) и полный window после latest removal/report/appeal finality;
- active report и pending linked appeal блокируют expiry;
- eligible rows выбираются bounded batch через `FOR UPDATE SKIP LOCKED` без starvation deferred cases;
- private storage disjoint from `/uploads`, 0700/0600 + systemd `UMask=0077`;
- record-directory confinement запрещает cross-record/path traversal deletion;
- expiry удаляет private bytes и file-locating metadata, сохраняя decision/audit linkage;
- отдельный daily systemd worker + aggregate due/purged metrics;
- application-level expiry не заявляется как forensic wipe для snapshots/backups;
- functional exact-head CI #595 green до release sync.
- осталось отдельно: production calibration protective holds и backup/snapshot lifecycle alignment.

### Stage 6.8 checkpoint 9 — Protective-hold calibration / storage lifecycle ✅ `0.6.18-alpha.1`
- canonical `off | shadow | enforce` modes;
- shadow пишет would-hold evaluations, но не создаёт restrictions;
- explicit human labels `true_positive / false_positive / unclear`;
- per-signal-family false-positive gate и conservative candidate-capture proxy;
- enforce требует одновременно data-ready calibration и explicit operational approval;
- legacy ENABLED flag не обходит новый gate;
- calibration CLI и moderator dashboard;
- declared backup/snapshot retention preflight для private moderation evidence;
- retention-worker installer fail-closed без storage lifecycle declarations;
- CI rehearsal проверяет shadow/no-sanction, bad-FP blocking, no-approval blocking и allow-listed enforce path;
- synthetic CI labels не считаются production calibration data.

Открыто после checkpoint: накопление реальной human-reviewed shadow выборки, operational approval decision и проверка, что заявленные backup/snapshot сроки реально настроены у storage provider.

### Stage 6 checkpoint 11 — External delivery observability ✅ `0.6.19-alpha.1`
- aggregate email/Web Push metrics показывают pending/due backlog, processing, expired claims, retry pressure, delivered/failed и failure-class counts без Account IDs или message content;
- stale backlog alert thresholds отделены от delivery policy и не меняют suppress/retry behavior;
- admin-only operations endpoint и standalone CLI дают machine-readable health;
- `--require-healthy` fail-ит на stale due backlog или expired processing claims;
- email/Web Push workers пишут structured completion events с aggregate counters;
- structured-log helper fail-closed отклоняет token/secret/password/email destination/push endpoint/key material/message-content field names;
- PostgreSQL integration проверяет operational detection и отсутствие seeded private identifiers в metrics output;
- CI запускает observability CLI как отдельный machine gate.

### Stage 6 checkpoint 12 — Browser / security launch gate ✅ `0.6.20-alpha.1`
- SPA browser default переведён на same-origin `/api`; dev/preview proxy обслуживает HTTP + WebSocket без legacy localhost cross-origin fallback;
- CSRF требует signed HttpOnly cookie и matching in-memory `X-CSRF-Token` header proof;
- unsafe requests сами bootstrap-ят CSRF, поэтому registration/login/refresh не зависят от mount-time race;
- Playwright gate выполняет registration, reload/refresh rotation, Messenger route, logout/revocation и login;
- matrix: Chromium, Firefox, WebKit/Safari-compatible engine и narrow mobile Chromium;
- access bearer не сохраняется в local/session storage, notification permission не запрашивается на bootstrap;
- CI блокирует возврат `http://localhost:9000` browser fallback;
- production dependencies проходят обязательные npm/pip vulnerability audits без allow-list исключений;
- functional exact-head CI #637 green: dependency-security + frontend + full backend + all browser projects.

### Stage 6 checkpoint 13 — UI motion / loading polish ✅ `0.6.21-alpha.1`
- route transitions используют короткий out-in motion и delayed/min-visible progress, без искусственного ожидания быстрых переходов;
- shared state/popover/skeleton/spinner primitives поддерживают `prefers-reduced-motion`;
- Create Space modal, Persona dropdown, registration steps и profile settings больше не появляются/исчезают мгновенно;
- Messenger получил честные loading skeletons, error/retry и перестал показывать ложное empty-state до ответа API;
- ключевые login/register/profile/join/create actions показывают pending feedback;
- root `update.sh` восстановлен как совместимый entrypoint к `ops/deploy.sh`;
- functional exact-head CI #645 green: frontend, dependency-security, full backend и Chromium/Firefox/WebKit/mobile browser-smoke.

### Stage 6 checkpoint 13.1 — Mobile routed-content hotfix ✅ `0.6.21-alpha.2`
- route transition теперь анимирует стабильный DOM wrapper и не зависит от fragment-root конкретного view;
- browser gate проверяет реальную видимость Space Discovery content после registration/reload/login;
- JWT issuance получил unique `jti`, исключающий same-second refresh-token collisions.

### Stage 6 checkpoint 14 — Space member-capacity concurrency ✅ `0.6.22-alpha.1`
- direct join, invitation accept и pending-member approval используют общий PostgreSQL admission lock;
- active membership COUNT выполняется после lock, поэтому `member_limit` не переполняется конкурентными запросами;
- duplicate same-Account join остаётся идемпотентным;
- deterministic PostgreSQL rehearsal конкурирует за последнее место между разными activation paths;
- Space service UUID lookup исправлен: public UUID больше не передаётся как integer primary key.

### Stage 6 checkpoint 14.1 — Mobile room navigation / viewport hotfix ✅ `0.6.22-alpha.2`
- incoming route view монтируется сразу; outgoing frame fade-ится absolute и не может оставить пустой shell;
- room loading встроен в `space-main` skeleton вместо отдельного flex-loader;
- mobile room shell следует `100dvh` + shared topbar/bottom-nav/safe-area tokens без legacy minimum height;
- mobile navigation/composer/header density уменьшена;
- browser gate создаёт реальный Space, входит в комнату без reload и проверяет отсутствие document vertical overflow.

### Stage 6 checkpoint 15 — DST-correct recurring Activities ✅ `0.6.23-alpha.1`
- Activity хранит IANA timezone отдельно от canonical UTC instant;
- daily/weekly/monthly recurrence сохраняет локальное wall-clock время через DST;
- spring-forward gap и fall-back ambiguity имеют детерминированную политику;
- occurrence materialization/reminders используют тот же timezone-aware recurrence engine;
- SPA передаёт browser timezone, API валидирует IANA zone names;
- Amsterdam DST contract tests закрепляют spring/fall/weekly/monthly semantics.

### Stage 6 checkpoint 16 — Multi-source organic discovery candidates ✅ `0.6.24-alpha.1`
- default discovery pool больше не начинается только с newest catalog slice;
- bounded источники: membership/pending, recent distinct-author activity, upcoming Events/Activities, shared tags/purposes и freshness fallback;
- round-robin dedupe не позволяет одному источнику монополизировать общий cap;
- старые Spaces могут вернуться в candidate pool после новой активности;
- canonical eligibility остаётся до ranking, explicit filters сохраняют catalog semantics;
- `organic-v2` не использует paid/support/currency или legacy `Room.rating`;
- PostgreSQL + contract tests фиксируют source diversity, bounded work и privacy/ranking boundaries.

### Stage 6 checkpoint 17 — Discovery query profiling / latency guard ✅ `0.6.25-alpha.1`
- privacy-safe profiler измеряет SQL statement/select count, DB time и wall time без params/IDs/payload;
- operational CLI поддерживает machine-readable JSON и max-statements/max-wall gates;
- PostgreSQL fixture содержит 260 Spaces плюс membership/shared/recent/upcoming candidate context;
- organic-v2 path ограничен 30 round-trips, explicit-filter path — 20;
- broad 5s wall ceiling ловит N+1/catastrophic regressions без flaky microbenchmark semantics;
- performance rehearsal входит в общий PostgreSQL CI gate.

### Stage 6 checkpoint 18 — Large-pool discovery privacy/block regression ✅ `0.6.26-alpha.1`
- 260+ Space fixture проверяет privacy/block semantics после насыщения candidate pool;
- blocked-owner public recommendation подавляется без membership, existing active membership сохраняется;
- private outsider Space не проходит canonical eligibility даже при recent/upcoming candidate signals;
- pending private membership не получает recent/upcoming live-context reasons/projection;
- response проверяется на отсутствие sensitive sentinel name/UID;
- privacy path остаётся внутри discovery query/latency budget.

### Stage 6 checkpoint 19 — Realtime Redis pool profiling ✅ `0.6.27-alpha.1`
- privacy-safe pool snapshot показывает max/in-use/available/created/headroom/utilization без Redis URL/credentials/tickets/Account IDs;
- admin-only operations endpoint даёт текущий pool health;
- bounded profiler гоняет production RealtimeService primitives, а не synthetic raw-command microbenchmark;
- CI уменьшает pool до 12 connections и запускает 120 operations при concurrency 10;
- functional run #748: 0 errors, peak 11/12 in-use, 0 saturation samples; p95 19 ms рассматривается только как наблюдение конкретного runner, не SLO;
- machine gates контролируют error rate, broad p95 ceiling и saturation samples;
- полный functional exact-head CI #748 green.

### Stage 6 checkpoint 20 — Upload / media security hardening ✅ `0.6.28-alpha.1`
- strict server MIME allowlist; unknown/SVG/HTML/legacy office/archive payloads rejected;
- decoded/streamed actual-byte caps replace trust in client-declared size;
- supported raster/audio/video/PDF/OOXML payloads require signature/magic validation;
- atomic UUID public writes, path confinement and partial-file cleanup;
- Messenger/Space share one validated upload pipeline with all-or-nothing per-message file/byte caps;
- Account-level media volume uses distributed Redis weighted limiting;
- raw Messenger `data:` metadata persistence removed; avatars restricted to raster images;
- upload responses add `nosniff`, sandbox CSP and same-origin resource policy; documents force attachment disposition;
- frontend accept list mirrors server policy;
- functional exact-head CI #758 green across backend, frontend, dependency-security and browser-smoke.

### Stage 6 checkpoint 21 — Moderation privacy projections ✅ `0.6.29-alpha.1`
- reporter Trust & Safety history больше не выводит target Account UID/primary Persona, queue priority, moderator assignment или internal resolution code;
- Space report history не выполняет скрытую Account→primary-Persona корреляцию;
- target-facing platform restrictions содержат только scope/capability/public explanation/status/timing;
- moderator-only restriction view сохраняет report/actor/target/reason/origin для внутренних workflows;
- Safety Center не рендерит target identity из moderation history;
- PostgreSQL rehearsal проверяет две Persona одного Account и отсутствие утечки второй Persona через report projection;
- functional exact-head CI #770 green: backend, frontend, dependency-security и browser-smoke.

### Stage 6 checkpoint 22 — PostgreSQL pool observability ✅ `0.6.30-alpha.1`
- SQLAlchemy pool size/overflow/timeout вынесены в bounded environment settings;
- admin-only runtime endpoint показывает privacy-safe checked-out/in, overflow, headroom, utilization и near-capacity health;
- метрика явно имеет `scope=current_process`: каждый Uvicorn worker владеет собственным pool;
- standalone CLI исключён как вводящий в заблуждение для live worker pools;
- capacity planning документирован как per-process capacity × worker count плюс другие PostgreSQL clients;
- functional exact-head CI #787 green до release/version sync.
