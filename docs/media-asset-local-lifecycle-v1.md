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
