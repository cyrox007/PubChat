# PubChat Identity v2

## Why it exists

Legacy `users` mixes authentication, public profile, platform role, rating, privacy-adjacent fields and social data in one row. Identity v2 separates those responsibilities so PubChat can support Persona, privacy, multiple clients and later multiple Personas without making security depend on public profile data.

## Canonical entities

### Account

Private platform identity and lifecycle. Account is the subject of authentication, trust, abuse controls, blocks and platform roles.

Account is not a public profile.

### Persona

Public social identity: handle, display name, avatar, bio and social intent. A primary Persona exists today; the schema allows multiple Personas later without pretending they are independent Accounts.

### Credential

Authentication/recovery material such as password, email and phone. Credential data does not belong in public Persona responses.

### IdentitySession

Server-side refresh session. Only SHA-256 of the high-entropy refresh token is stored in the canonical session table. Sessions can be rotated and revoked independently.

### PrivacySettings

Persona-facing privacy and contact preferences. Location is hidden by default. DM policy is exposed to clients as social/contact context; full server-side messaging enforcement belongs to the social/messaging workstream.

### PlatformRole / PlatformPermission

Platform authorization is separate from Persona reputation and, later, Space-scoped roles. Admin API authorization reads Identity v2 RBAC instead of trusting frontend state or JWT role claims.

### AccountRelationship

Account-level relationship foundation for block/friend/follow-style semantics. A future Persona cannot bypass an Account-level block.

## API projections

`/identity/v2` is the client-facing identity surface.

- `POST /register` — creates Account + primary Persona + password Credential + PrivacySettings + Session and signs the client in;
- `POST /login` — authenticates handle/email/legacy phone + password;
- `POST /refresh` — rotates the refresh session;
- `POST /logout` — revokes the current refresh session;
- `GET /me` — private authenticated Account/Persona projection;
- `GET /profiles/{account_uid}` — privacy-aware social profile;
- `POST /personas/batch` — minimal presence projection for shared realtime UI;
- `PATCH /persona` — edit the current primary Persona;
- `PATCH /privacy` — edit current Persona privacy/contact settings.

ORM objects are never intended to be public API contracts.

## Migration strategy

The migration is deliberately additive.

1. New tables are created next to legacy `users`.
2. Every existing user is backfilled into one Account and one primary Persona.
3. Existing password/email/phone material is moved into Credential rows.
4. Legacy global roles are mapped to platform RBAC.
5. Existing refresh cookies are lazily upgraded to `IdentitySession` on first v2 refresh, avoiding a forced logout wave.
6. New SPA registration writes Identity v2 and a minimal legacy User row while rooms/messages still reference `users.uid`.
7. Feature-by-feature migration removes legacy reads. Sensitive `/users/{uid}` and `/users/by-uids` reads are already retired.
8. Legacy `users` security/profile columns can be removed only after rooms, messages, moderation and admin stop depending on them.

## Compatibility rules

- New frontend/native features must not add fields to legacy `users` API contracts.
- New public identity reads use Persona projections.
- New authorization reads Account/RBAC or later Space-scoped permissions.
- Compatibility writes may synchronize the small subset still consumed by old room/messenger code, but Identity v2 remains canonical.

## Known transitional debt

- browser access token is still persisted in `localStorage`; refresh token is HttpOnly and server-side sessions store only its hash;
- the old `/users/registration`, `/users/login` and related routes remain deprecated for old clients;
- rooms/messages still reference legacy `users.uid`;
- DM policy is represented in Identity v2 but hard enforcement will be integrated with messaging/social rules;
- only the primary Persona is active in the UI; multi-Persona switching is a later product stage.

These are explicit migration constraints, not target architecture.

## Web registration (#169)

- The public Persona handle check is advisory, uses a shared Redis IP-keyed budget (30 per minute, 120 per hour) and returns no-store. Redis errors fail closed for the preflight; registration remains authoritative.
- The SPA debounces handle input for 450 ms, cancels and invalidates earlier responses, and treats malformed/error responses as unverified. A final conflicting registration is mapped to HTTP 409 with full transaction rollback.
- The database enforces case-insensitive Persona handle uniqueness (including concurrent registrations with differing case). Before migration, operators can check for historical conflicts using `SELECT lower(handle), count(*) FROM personas GROUP BY lower(handle) HAVING count(*) > 1`. The unique index intentionally fails on duplicates; reconcile those identities explicitly, never rename/merge automatically.
- Email is optional. Public email/phone preflight routes now return format-only with null availability, never a lookup. Legacy username checks only public handles and uses the same quota. Registration private credential conflicts use generic 409; successful immediate signup (201) versus 409 necessarily remains distinguishable, as do timing differences: password hashing runs before checking private email/phone, but database/session work differs. Full enumeration prevention requires a separately approved verification-first protocol; do not claim it here. Legacy registration adapts canonical atomic creation while keeping the legacy response shape. Old clients that assume boolean availability must migrate; current native clients do not use email preflight.
- Password length is 8–128, confirmation is mandatory in the Web form; the meter is only an estimate, not a breached-password check.
- Native Android/iOS behavior and physical-device acceptance remain separate parts of #169.

- Redis checks precede PG checkout, have 2s command budget and 0.5s cleanup deadline; failures return 503, quota 429 takes precedence over cleanup failure. Shared NAT budget and trusted proxy configuration require operator review before production, never trust arbitrary forwarded headers.
- New hashes use Passlib bcrypt_sha256 (prehash handles all UTF-8 bytes); legacy bcrypt verifies as before, including historical 72-byte equivalence. Do not silently rehash ambiguous historical passwords; reset by explicit user change. Old server downgrade cannot verify new hashes unless it includes the dual-scheme verifier.
- Index creation on populated data can lock writes. Run collision query above, estimate index build window in a restored copy and schedule maintenance; stop if conflicts, no automatic renames. No production verification performed.

- Full npm dev dependency audit remains a separate build-tooling risk; production dependency gate stays mandatory. Do not mix tooling upgrades with identity fixes without advisory-specific evidence.

## Registration R11–R14: rolling deployment and resource isolation

- **Verifier-first** release defaults to `PASSWORD_HASH_WRITE_SCHEME=bcrypt`, accepts both old bcrypt and bcrypt_sha256 hashes, rejects >72 UTF-8 bytes/NUL with controlled 422 until activation (no silent truncation). After all worker processes, jobs and rollback candidate contain dual verifier, set `PASSWORD_HASH_WRITE_SCHEME=bcrypt_sha256` for all workers. New hashes support 8–128 Unicode characters; remove compatibility phase only after confirming complete rollout. Do not silently downgrade existing hashes or auto-rehash historically ambiguous bcrypt. To roll back application logic after activation, retain dual verifier in rollback build; reverting to bcrypt-only predecessor would lock new accounts out. Stop writes or use dual-verifier rollback if activation must be reversed; verify old and newly created synthetic accounts against rollback build first.
- Password paths: v2 and legacy registration share canonical service and both projections store same hash; legacy and v2 login use same verifier. No active password reset/admin change path found in inspected handlers; historical migration copies stored hash unchanged. Admin/import must not introduce their own hashing. Old bcrypt equivalence beyond 72 bytes requires explicit password reset, not automatic login rehash.
- `register` and legacy signup share hashed-IP Redis registration budget 30/min and 120/hr before password work and ORM SQL; login has separate shared budget. Username preflight remains separate. Rate limits behind NAT are collective; use verified trusted proxy configuration only. No raw email or phone in rate keys, private conflicts generic. Immediate signup 201 vs 409 and timing differences remain: [#187](https://github.com/cyrox007/PubChat/issues/187) separately governs verification-first.
- Each worker reserves one active signup and one active login computation, 6 signup and 2 login waiting (2 active/8 total waiting), wait up to 2s, running wait up to 5s; controlled 503 with Retry-After on overload, no DB checkout during hashing, cancelled request retains capacity until actual computation ends. Login releases DB before verification, checks account/credential unchanged before creating session. Do not increase PG pool to hide saturation. Candidate benchmark uses same runner, actual ASGI/PG/Redis and live Space/Messenger WS control ping; run only isolated chat_ci. See CI registration profile log.
- Legacy compatibility: `check-email`/`check-phone` and v2 email availability return null + format_valid, never true for unknown. Historical strict boolean consumers require migration; current native clients use v2 handle GET with Boolean and register POST, not these preflight routes. Android AppController/PubChatAPI handles non-2xx as ApiFailure; iOS PubChatAPI throws APIProblem and SessionViewModel defer resets busy state. Web treats malformed availability unverified, 409 generic except public handle, 422 policy/invalid, 429/503 retryable UI. Source compatibility only: native simultaneous CI/device testing remains #169 and Android R09 separate.

- Dev tooling fixes (full npm audit): vite 6.4.4→6.4.6 (GHSA-8g5g-mxqh-grgj, GHSA-p4f5-76q4-ffq7); cross-spawn 7.0.6→7.1.2 (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f); semver 6.3.1→6.3.2 (GHSA-rfgr-cjwv-66j6). Three lock entries only, official npm lock updates, full audit 0. Dev server/network and Windows build tooling risks, not production bundle dependencies. CI now enforces full moderate+ audit alongside unchanged production/Python gates.


## R15–R18 — authentication binding and temporary admission

- On both Identity v2 and legacy login, capture immutable initial identifier binding; after releasing the DB and verifying the password, recheck the original normalized binding under a row lock in the issuing transaction. Lock only the original row, not another account's reassigned identifier; re-resolve precedence/ambiguity. Revoked or reassigned identifiers return ordinary invalid_credentials / legacy 403 without new session or identifying details. Password and account state checks remain.
- Existing public `GET /service/version` now has additive `registration_policy: {max_characters:128,max_utf8_bytes:72|null}` and no-store. This is advisory, because a different worker may handle registration during rolling deployment. Unknown/old server does not prove validity. UTF-8 byte limit and NUL policy apply only in the compatibility writer phase; activated bcrypt_sha256 preserves 128 Unicode code points. Clients show explicit localized 422 and can manually refresh policy; no universal 72-byte cutoff.
- Web login/registration respect Retry-After (seconds/date, fallback 2 sec), leave fields intact, permit manual retry only after cooldown, never automatically resubmit. Existing current native source behavior and follow-up PRs tracked separately with dependency on the additive server policy; no claim of device acceptance.
- R18: repo default WEB_CONCURRENCY=2 (minimum 2), UVICORN_GRACEFUL_SHUTDOWN_SECONDS=30 (minimum 5). Per worker 1 signup +1 login active, 6+2 waiting; W workers => at most 2W active and 8W admitted waiting (2 workers: 4/16). Conservative rollout overlap one extra worker => 2(W+1)/8(W+1). This is arithmetic, not live production capacity; choose workers only after measuring cores/CPU saturation and memory on an authorized stand. CI-only worker harness exercises real bcrypt, two processes, per-worker peaks, cancellation and HUP; never exposed in production app.

- R19 discovered: legacy UserDevice and /refresh previously logged full refresh tokens (including newly issued token); replace with redaction and safe exception class, synthetic log capture verifies no old/new/access values. No production logs inspected; previously recorded logs may contain credentials, retention/access and any rotation require a separate authorized incident decision. This is not a claim that every unrelated exception log is sanitized.


## R20 — согласованный вход при изменении идентификатора

PostgreSQL READ COMMITTED выдаёт новый снимок каждой SQL-команде. Нормализованные Persona.handle имеют отдельную уникальность (case-insensitive), Credential — уникальность (kind, value_normalized). Межтабличная уникальность не обещается: числовой публичный handle может совпасть с телефонным идентификатором, телефон может иметь прежний вариант без плюса. V2 сохраняет приоритет одной Persona, иначе требуется ровно одна подходящая Credential. Общая выборка UNION ALL с приоритетом использует один снимок, не смешивая отсутствие Persona и последующее исчезновение конфликтующей Credential. Никакого глобального lock или SERIALIZABLE.

Начальная выборка фиксирует исходные row/account/password uid и hash как скаляры. PostgreSQL транзакция завершается до bcrypt. После CPU вход блокирует Account → password Credential → исходную binding row (проверяет исходный normalized predicate) → согласованный повторный resolver → legacy User (если связан). У legacy HTTP сохраняется собственное OR-требование уникальности старой User проекции; для мигрированного аккаунта дополнительно проверяются исходная canonical binding, пароль и Account в том же порядке, затем исходная User запись и повторное legacy разрешение. Строки без canonical mapping не получают новую Identity-сессию и сохраняют legacy контракт, если mapping не появился до финальной проверки. Не меняется формат ответа. Расходящиеся проекции отвергаются, не выбирается другое лицо. Legacy soft-delete меняет users.deleted_at; новый вход также проверяет это поле и is_active в финальной транзакции. Это не переработка delete/revoke уже созданных сессий.

Точка линеаризации canonical binding — финальный coherent SQL snapshot после блокировки исходной строки; последующая конкурентная вставка в другое пространство имён может завершиться между снимком и ответом. Такой уже начатый вход относится к состоянию снимка; следующий запрос учитывает новую запись. Изменение/удаление самой заблокированной строки сериализуется с входом. Независимые аккаунты не блокируются глобально. При синхронизации проекций writers должны соблюдать порядок Account → Credential → Persona/alias → User; фактические runtime writers — atomic registration (новые строки User/Account/Persona/Credential), secondary Persona creation под Account lock, legacy soft-delete только User; старый profile update не разрешает менять идентификаторы/пароль, V2 PersonaUpdateRequest не разрешает менять handle. Backfill/migrations изолированы от runtime; прямые admin/import SQL должны сохранять согласованность. Переименование/перенос/удаление alias/credential отдельно воспроизводятся синтетическими транзакциями.

## R21 — границы admission

Поддерживаемый runtime — Python 3.12. Положительный asyncio.wait_for использует timeout вокруг acquire в той же task, Semaphore.acquire восстанавливает значение при отмене после передачи permit. Между acquire и submit executor нет await. После submit отмена/таймаут запроса (5с) не снимают активную квоту до завершения фактического worker future. Admission timeout 2с, 503 Retry-After 2; registration 1 active/6 waiting, login 1 active/2 waiting, суммарно 2/8 на процесс. Отмена до/во время/на границе acquire, ошибка submit/функции и массовая отмена проверяются целевыми тестами, graceful rolling — отдельным Uvicorn процессным профилем. Это не ограничение fleet-wide: W процессов максимум 2W активных и 8W ожидающих, перекрытие rolling replacement может временно быть выше; реальные production параметры не проверялись.


## R24 — инвариант исторических проекций пароля

В поддерживаемых путях записи значение `User.hashed_password` и `Credential.secret_hash` для связанного Account должно совпадать **побайтно**, а не только проверять тот же пароль: обе HTTP-регистрации используют `register_account`, один вызов хеширования и одну транзакцию; офлайн backfill копирует исходный хеш без повторного хеширования. Переключение writer меняет только новые записи. В текущих активных профильных и административных обработчиках нет самостоятельной записи нового пароля; `User.create_user` без активного потребителя не является поддерживаемым отдельным writer. Будущий writer обязан обновлять обе проекции атомарно в установленном порядке блокировок. На login перезаписи нет.

| Состояние | Авторитет/результат |
| --- | --- |
| Legacy-only User без Account | Legacy User; старый API может авторизовать, V2 не создаёт Account автоматически. |
| Мигрированный bcrypt / bcrypt_sha256; новые обе регистрации | Canonical Credential + проверка согласованной User-проекции; оба API. |
| Разные соли того же пароля / разные пароли | Криптографически возможно, но не достижимо штатным dual-writer; обе проекции рассогласованы, оба API безопасно отказывают. Не исправлять автоматически. |
| Нет password Credential у связанного Account | Рассогласование, отказ обоих API. |
| Нет связанного User | Физическое удаление связанного User запрещает PostgreSQL FK; канонические аккаунты без legacy-проекции не создаются этими writer. |
| Soft-deleted/неактивный User, заблокированный Account | Отказ; восстановление проекций и отзыв старых сессий — отдельные операции. |
| Изменение пароля/Account/идентификатора в ходе bcrypt | R15/R20: повторная проверка в issuing transaction, нет сессии по устаревшему состоянию. Если backfill закончен до финальной проверки legacy-only mapping, такой вход также отклоняется. |
| Rollback writer | Только версия с dual verifier; запись bcrypt после активации bcrypt_sha256 не лишает чтения хеша нового формата. |

Отдельные тесты R24 проходят через HTTP на PostgreSQL: реальные хеши засеваются **до** Alembic upgrade и проверяются на мигрированной БД и восстановленной копии; новые пользователи — через четыре комбинации API/writer; разные хеши и отсутствующие строки моделируются исключительно как синтетическая порча данных. Независимый commit backfill во время реального ожидания bcrypt проверяет отказ и отсутствие PostgreSQL checkout на CPU; штатный backfill остаётся офлайн, это не новый online migration API. Ни одна проверка не меняет исторические реальные пароли.

Фактические результаты [CI первого кандидата](https://github.com/cyrox007/PubChat/actions/runs/51273899529/job/158385018885), `5b07484aa229ed59416c661a574e1d75bb7d7a89`: PostgreSQL 29/29 (+1 R24), legacy-only и конкурентная имитация backfill PASS, все 4 комбинации HTTP writer/схема и оба login PASS, 5 искусственно повреждённых состояний отклонены. Реальный Alembic upgrade/restore — по два теста 2/2; bcrypt и bcrypt_sha256, оба login на каждой из двух БД, hash неизменен. Основная запись кода verifier идентична 9e79597d и b10f53dd (blob 676c5dbf); main d2416377 также содержит dual verifier. Точный откат развёртывания на рабочем сервере не производился.


## R25 — завершающая межплатформенная проверка

Один серверный контракт: registration password 8–128 Unicode code points; compatibility writer bcrypt максимум 72 UTF-8 bytes без NUL, активный bcrypt_sha256 — полный диапазон. Не нормализовать и не обрезать пароль; confirmation проверяется как точная последовательность ввода (iOS UTF-8, не канонически эквивалентное Swift String equality). Unknown capability — нейтральная подсказка, а не новая блокировка. Явный 422 invalidates outstanding policy response; последующий manual policy fetch может принять актуальное состояние сервера.

R25.6: предварительная выборка включает `lower(User.username)` и `lower(Persona.handle)`; legacy fallback после IntegrityError по User — точное сравнение. Поддерживаемые оба HTTP writer атомарно создают Persona с unique normalized handle, поэтому параллельный регистронезависимый конфликт единого canonical writer разрешается через нормализованную Persona. Legacy-only User case variant проверяется preflight; отдельного online legacy-only writer нет. Проверки mixed HTTP race/исторического legacy-only preflight и реального unrelated constraint added; не ослаблять unrelated IntegrityError и не вводить новый writer/index без доказанной необходимости.
