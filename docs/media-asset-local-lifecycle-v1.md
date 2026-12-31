# #135.3 — закрытый lifecycle локальных MediaAsset

Следующий ограниченный внутренний срез после [#196](https://github.com/cyrox007/PubChat/pull/196)
и [#200](https://github.com/cyrox007/PubChat/pull/200). Реестр Account quota
и локальный immutable storage переиспользованы; Redis не является ledger.

## Контракт

- Нет HTTP-маршрутов, публичных URL, read/ready/publish, фонового worker и
  интеграции с Messenger/Spaces. `LocalAssetUploads` отключён по умолчанию;
  исключительно внутренний вызывающий код может явно включить его для
  выделенного локального хранилища. Конфигурация production не изменена.
  Вызывающий код обязан получить Account UID из серверной авторизации.
- Для тестируемого bounded local slice допустимы только
  1 байт — 8 MiB, назначение post/story/reel и ограниченный список заявленных
  MIME. MIME **не подтверждает** фактический тип и безопасность: bytes остаются
  в карантине. Multipart, пользовательская политика MIME/size и сканирование
  относятся к последующим этапам.
- `begin(account, request, metadata, ...)` атомарно фиксирует существующий
  reserve и durable asset intent перед записью байтов. Ключ хранения и asset
  UID — разные серверные случайные UUID; ключ не возвращается клиенту.
  Повтор запроса с другой метаинформацией отклоняется; одинаковый возвращает
  прежний asset и lease. Не допускается привязка ранее отдельно созданного
  резерва. Активность Account проверяется при begin и complete.
- `complete` удерживает блокировки ledger в прежнем порядке
  policy → Account → quota → reservation → asset, пишет через существующий
  immutable `put` и независимо сверяет фактические bytes с `head`.
  Повторно проверяет deadline по DB clock. Только успешный commit ledger
  и смена состояния на `quarantined` в одной транзакции означают успешную
  загрузку. Никакое состояние не означает готовность для публикации.
- Отмена, ошибка проверки/записи и истечение lease удаляют только opaque key
  выбранного незавершённого intent и освобождают reserve ровно один раз.
  `abort(expired_only=True)` не отменяет действующий lease; повтор terminal
  идемпотентен. Успешные карантинные bytes не удаляются отменой.
- Crash между сохранением файла и DB commit оставляет **durable pending
  intent**, а не потерянный анонимный объект. Повтор проверяет неизменяемый
  ключ, либо explicit abort очищает его. Временные файлы имеют prefix
  конкретного key; убираются при повторе или отмене под той же блокировкой.
  Ошибка удаления не стирает intent и не освобождает reserve до успешного
  повторного cleanup. POSIX fsync файла и директории предшествует DB commit.
  При отмене coroutine SQL lock удерживается до завершения filesystem
  worker. Это не распределённая транзакция между DB и filesystem:
  при потере DB-соединения поздний writer может оставить bytes после abort.
  Повтор cleanup по discarded intent удаляет такой остаток; ключ никогда
  не переиспользуется. Полный durable reconciler остаётся обязательным
  перед production, в том числе повтор terminal cleanup.
- Private root должен принадлежать единственному provisioned coordinator,
  не пересекаться со static/uploads/moderation roots, иметь закрытые POSIX
  права. Не запускать одновременно прямые storage writes в этот root.
  Защищённое хранение root и filesystem durability — требования оператора.
- Компенсирующего списания committed bytes пока нет. FK RESTRICT не допускает
  каскадной физической утраты привязки при удалении Account; политика
  refcount/retention/account erasure и массовый reconciler обязательны до
  подключения production.

## Миграция и проверки

`c8t2v7w77007` после `b7s1u6v66006`: новая пустая таблица, существующие
учётные записи и uploads не меняются. Downgrade безопасен только без intent
(иначе сохраняем данные/указатели). CI запускает профильный тест на той же
изолированной PostgreSQL, что и существующий ledger.

`PUBCHAT_MEDIA_QUOTA_POSTGRES=1 python -m unittest tests.test_media_asset_postgres_integration -v`
из backend: real PostgreSQL, реальные временные файлы и независимые async
sessions, failure injection, конкуренция и cancellation. Только отдельная
синтетическая БД `chat_ci` / `pubchat_media_quota_test`, не production.

Остались S3/MinIO и отдельные реальные provider tests, quarantine scanning,
ACL/выдача, user API/admin RBAC, configurable policy, retention/deletion и
reconciliation worker, refcount/legacy migration, мониторинг и cost.
Не считать #135 закрытой или социальный контент включённым.

## #135.6 — строго локальный синтетический HTTP binding

Это отдельный тестовый слой над тем же `LocalAssetUploads`, не включение
медиаплатформы. В обычных конфигурациях **маршрутов нет**; никакой каталог
не создаётся и локальный storage не открывается. Opt-in
`LOCAL_MEDIA_UPLOAD_API_ENABLED=true` дополнительно требует DEBUG, явный
`SERVER_HOST`, `SERVER_ADDR`, `DB_HOST`, Redis и все `FRONTEND_URL` только
loopback; только синтетические `chat_ci`, `chat_browser_ci`,
`pubchat_media_quota_test`, без socket activation/Sentinel. При запуске через
`run_server.py` proxy headers отключены; запрос с не-loopback peer/Host/Origin
или любым Forwarded/X-Forwarded и известными proxy headers отклоняется.
Даже намеренная подмена peer доверенным ProxyHeadersMiddleware не пропускает
маршрут. Не размещать этот тестовый listener за proxy/туннелем и не открывать
наружу. Это guard для локальных испытаний, не разрешение на real deployment.

`LOCAL_MEDIA_UPLOAD_ROOT` — явный существующий абсолютный приватный каталог
(на POSIX без прав group/other), вне рабочего каталога приложения, static,
uploads, moderation и E2EE roots. Не создаётся автоматически. Нет чтения,
публичной ссылки, file serving, publish/ready, multipart, S3, UI, новых
ledger/migration и фонового cleanup. Только синтетические байты; никаких
подлинных пользовательских материалов до отдельной политики безопасности,
retention/erasure, scanning и reconciliation.

### Контракт

- `POST /media/v1/local-uploads` — bounded JSON 4 KiB: `request_uid` UUID,
  `size_bytes` строгий целый от 1 байта до 8 MiB, SHA-256, purpose post/story/reel,
  допустимый заявленный MIME. Никаких Account/Persona/filename/storage_key
  полей; lease фиксирован 300 секунд. Существующая atomic reservation +
  durable private asset intent. Повтор той же метаинформации возвращает
  прежнее состояние, несовпадение — 409.
- `PUT /media/v1/local-uploads/{request_uid}` — только
  `application/octet-stream` без сжатия, owner-only admission сверяет размер
  intent до чтения; ограниченные Content-Length и actual stream (включая
  chunked), 15-секундный body deadline и до двух одновременно буферизуемых
  небольших uploads на процессе. После потока повторная проверка текущей
  сессии, активного Account и media.upload/account.access внутри тех же
  ledger locks. Только проверенные exact bytes + независимый HEAD + атомарный
  commit дают `quarantined/committed`; это **не verified safe media / ready**.
  Битая контрольная сумма/короткий chunked stream → terminal discarded
  + один возврат pending reservation; транспортный cap/invalid length/
  timeout/ошибка Redis до записи оставляют pending для явного retry/abort.
  Необъявленный тип и содержание остаются недоверенными, никакой выдачи.
- `POST /media/v1/local-uploads/{request_uid}/abort` — пустое тело; только
  свой существующий pending/discarded intent через прежний cleanup. Повтор
  quarantined/committed оставляет bytes и used quota неизменными. Запрет
  media.upload не разрешает init/complete, но активный Account может
  освободить собственный pending резерв; отзыв session/account.access
  блокирует и HTTP abort. Внутренний recovery abort без HTTP session
  по-прежнему отдельный.
- Существующие auth, signed cookie/header CSRF, текущая Identity v2 session,
  Account lock + session shared lock защищают mutation от concurrent
  revocation; повторная проверка времени сессии перед commit после I/O.
  Если срок сессии истёк во время I/O, commit исключён, durable pending
  intent остаётся для internal recovery; не удалять чужие/committed bytes.
  В ответе no-store только asset UID, lifecycle/reservation status и lease.
  Storage key, hash, path, owner, содержимое и другие Account не выдаются.
- 60 запросов в минуту на Account плюс существующий distributed weighted
  `media-upload-bytes` budget до чтения. Redis недоступен/ошибка — 503 без
  process-local fallback. 401/403 сессия/права, 404 non-owner/нет intent,
  409 conflict/discarded, 413 cap, 415 неподдерживаемый тип кодирования,
  422 неверная метаинформация/длина, 429 rate/concurrency, 507 нет квоты.
  Никакой новый провайдер и никакой новый durable счётчик.

### Доказательства

Существующий `test_media_asset_postgres_integration` расширен actual local
Uvicorn (штатные logging/proxy options, без WatchFiles reloader), независимыми
HTTP clients с синтетическими session/CSRF, настоящими PostgreSQL/Redis и
закрытым filesystem. Дефолт route absent, invalid gate, proxy spoof, stream
cap, idempotency, конкурентный commit, другой Account, quota/rate/Redis
failure, checksum, own abort, media sanction и отзыв сессии после actual
byte admission. Нормальные local-upload logs проверяются на отсутствие
синтетических токенов, содержимого, hash, root, storage key и query marker.
Отдельный намеренный static 404 probe передаёт знаемый только тестом
opaque key как **caller-controlled public path**; единственная допустимая
появившаяся запись — именно это 404 echo существующего access logger, не
утечка из upload API. Все остальные упоминания маркеров приводят к отказу
теста. Приватные bytes остаются неотдаваемыми; не подменять отсутствие
маршрута проверкой заглушки.

Остаются обязательными до любого реального включения: retention/privacy/
erasure, durable expiry/reconciliation/orphan recovery, scan/type sniff/
processing policy, production authorization/download isolation, signed URL/
S3/multipart, abuse/traffic/daily limits, operator approval и реальная
production candidate acceptance. Этот срез не закрывает #135.

## #135.7 — ограниченное внутреннее восстановление синтетических intent

`LocalAssetUploads.reconcile_local_test_account(account_uid, limit=32,
 cursor=None)` — один **ручной внутренний** проход для известного синтетического
Account. Не маршрут, CLI, scheduler или массовое удаление. По умолчанию
недоступен. Использует тот же явный opt-in и local test settings/root, что и
#135.6; проверяет, что ранее созданный Database engine привязан к этой же
конфигурации. Не принимает путь, ключ объекта или произвольный SQL от
вызывающего кода. Обычная конфигурация не запускает этот механизм.

- Выборка не более `limit + 1` строк (1–32 фактически обрабатываемых); keyset
  по `request_uid` в рамках одного Account, существующий уникальный индекс
  `(account_uid, request_uid)`. Только pending с истекшим lease по DB clock
  или discarded с истекшим lease, либо с уже закрытым noncommitted резервом.
  Quarantined/committed, действующий pending lease, чужие Account, unbound
  ledger reservations и анонимные файлы в root не являются кандидатами.
- Discovery без блокировок и без чтения содержимого. Каждая запись отдельно
  повторно проверяется штатным `abort(expired_only=True)` под прежним порядком
  SQL-блокировок. Если конкурентная транзакция успела commit до истечения
  lease, последующий cleanup увидит quarantined/committed и не удалит bytes.
  Даже противоречивый discarded с живым pending lease не удаляется.
  При обнаружении несовместимого committed состояния удаление запрещено;
  произвольная починка accounting не выполняется.
- Возвращаются только `examined`, `discarded` (включая повторный cleanup ранее
  discarded), `protected` (перепроверка сохранила объект) и `next_cursor`.
  Cursor типизирован и привязан к тому же Account; `None` означает конец
  прохода. Следующий полный проход начинается с `None`: поздняя запись после
  DB disconnect или новый expired intent позади предыдущего cursor будет
  найден позже. Старые discarded записи остаются durable; не удалять их,
  пока не согласована retention/reconciliation политика.
- Discovery и каждая операция имеют ограничение 10 секунд на асинхронном
  уровне. Это не абсолютный deadline для зависшего filesystem syscall:
  как и раньше `_io_locked` при отмене удерживает SQL lock до выхода
  worker. При любой ошибке/cancellation вызывающему возвращается исключение,
  а не ложный успешный cursor. Повтор с исходным cursor безопасен, включая
  partial pass, удаление файла до DB rollback и повторное освобождение
  резерва. Не обещает автоматической доставки выполнения или repair DB.

Профильный real PostgreSQL/FS тест проверяет два независимых Account,
ограниченный keyset, чужой cursor, отсутствие opt-in/DEBUG, несоответствие
настроек connected engine, active/existing committed and arbitrary key,
закрытый резерв, недавний stage, late orphan, ошибку FS, rollback после
удаления, две конкурентные sweep, реальный stale read при незавершённом
commit и cancellation с сохранением lock до завершения I/O. Только синтетика.

Это не production reconciler, не политика committed media retention и не
автоматическое удаление пользовательских данных. Остаются обязательными
retention/refcount/Account erasure, reconciliation provider/S3, scan/processing,
ACL и отдельная реальная приёмка. #135 остается открытой.
