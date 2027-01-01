# #135.2 — durable Account media quota (внутренний слой)

Часть [#135](https://github.com/cyrox007/PubChat/issues/135), логически
следующая после [#196](https://github.com/cyrox007/PubChat/pull/196) (закрытые
байты). Модель независима от поставщика и не импортирует storage adapter.
Не является пользовательским upload API, готовой медиаплатформой или
проверенной эксплуатационной квотой.

## Правила и транзакция

- `media_quota_policy` — singleton с глобальным default; начальное значение
  NULL означает «не настроено», не «безлимитно». Nullable override хранится
  на Account; NULL наследует default, значение 0 явно запрещает новый
  объём. Существующее сообщение, файл или Persona не мигрируются и не
  считаются автоматически.
- `account_media_quotas` учитывает used/reserved в BIGINT; остаток
  max(0, limit-used-reserved), отсутствие настроенного лимита не допускает
  новый reserve. Изменение default/override не удаляет байты и не отменяет
  уже допущенные резервы. Последние могут быть подтверждены в срок даже
  при пониженной квоте.
- `media_upload_reservations` — durable запись попытки с ключом
  (Account UID, request UUID), неизменным логическим объёмом, DB-clock
  deadline и состоянием pending/committed/released/expired. Первый reserve
  увеличивает reserved; commit перемещает ровно подтверждённый размер в
  used; release/expiry освобождает только pending bytes. Повторы возвращают
  исходное состояние/срок, не расходуют квоту второй раз. Повтор
  request UUID с другим размером — конфликт. Терминальное состояние
  не возвращается в pending. Commit успешен **только** при ответе
  committed. Release после committed не удаляет использованные байты.
- Все операции с Account используют блокировки в одном порядке:
  policy shared (global update exclusive) → Account → quota → reservation.
  Это сериализует параллельные Persona/устройства того же Account и создание
  первой quota-строки. Дедлайн читается с DB wall clock после получения
  блокировки. Внутренний метод flush, но не commit: вызывающий сервис
  открывает транзакцию, выполняет одну логическую операцию и сам фиксирует
  либо откатывает её. Domain failure требует отката этой операции.
- TTL задаёт вызывающий сервис (1–3600 секунд); expiry method освобождает
  максимум 100 просроченных резервов конкретного Account за вызов. Replay,
  commit и release проверяют срок выбранного pending резерва. До рабочего
  планировщика другие просроченные резервы могут консервативно уменьшать
  остаток, пока не выполнена явная очистка; никакой фоновой очистки не
  включено автоматически.
- Изоляция владельца задаётся Account UID, не Persona. Будущий авторизованный
  API должен получать Account из серверной сессии, не из произвольного
  поля запроса. Для commit вызывающий coordinator обязан проверить storage
  actual size/checksum/ownership; этот ledger не читает объект и не делает
  вывод о его готовности. Любой статус pending/released/expired запрещает
  публикацию.

## Миграция

Одна линейная ревизия `b7s1u6v66006` после `a6r0t5u55005`. Только новые
таблицы, ограничения и singleton с NULL; нет изменения данных существующих
пользователей или файлов, нет автоматической активации квот.
Downgrade отказывается удалять настроенный policy/существующий учёт.
Включение в рабочем API и миграция legacy только отдельным проверенным релизом.

## Проверки

`cd backend && python -m unittest discover -s tests -p test_media_quota_contract.py -v`
проверяет вычисление остатка, ввод BIGINT, переход состояния без повторного
списания и компиляцию PostgreSQL ORM-ограничений.

`PUBCHAT_MEDIA_QUOTA_POSTGRES=1 python -m unittest tests.test_media_quota_postgres_integration -v`
в CI требует отдельную PostgreSQL16 `chat_ci`, либо отдельную локальную
`pubchat_media_quota_test`, уже мигрированную. Положительные и отрицательные
сценарии: два Persona одного Account, конкурирующий последний байт,
replay/conflict, независимый Account, downgrade и нулевая override,
rollback reserve/commit, commit/release race, expired и ограниченная очистка.
Синтетические Accounts; тест восстанавливает policy и удаляет свои fixtures.
Не запускать тест на боевой БД.

## Что остаётся после этого среза

MediaAsset и immutable references, provider verification и S3 adapter/MinIO,
RBAC/audit для административных настроек, quotas по purpose/rate/plan,
удаление committed media с учётом refcount/retention/evidence, durable
reconciliation/expiry worker и object orphan cleanup; quarantine/scan,
обработка и раздача с ACL, staged legacy migration и фактическая приёмка.
Не создаём активных upload routes и не расходуем деньги; #135 не закрывается.

Следующий срез: [закрытый Local MediaAsset lifecycle](media-asset-local-lifecycle-v1.md)
с явной привязкой durable intent к резерву и verified storage; не S3 и
не пользовательский API.
