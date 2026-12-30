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

## #135.4 — настройка лимитов администратором

Отдельный зависимый срез после #213, без включения upload API, открытых
объектов, S3, сканирования или потребительского экрана использования.
Экран «Операции» существующей панели администратора содержит общий лимит;
карточка пользователя — индивидуальный лимит **его Account**, серверное
соответствие берётся из существующего overview, а не из Persona. Обычный
пользователь и модератор не получают эти административные данные.

- GET/PATCH `/admin/media-quota/default`, GET/PATCH
  `/admin/media-quota/accounts/{account_uid}`. Успешные ответы no-store;
  изменения проходят штатный CSRF и серверный `require_admin`. Роль и
  активность Account повторно проверяются под транзакционными блокировками.
  Account отсутствует/неактивен — 404, нет policy — 503, неверные поля —
  422, устаревшие ревизии — 409 без изменений.
- Все байты и ревизии в JSON — канонические десятичные строки (максимум
  signed BIGINT), NULL означает ненастроенный default либо наследование
  default для Account. 0 — явный запрет новых резервов.
  PATCH принимает только `limit_bytes`, `expected_revision`,
  `expected_default_revision`. Смена общего лимита инвалидирует и
  устаревший экран индивидуального лимита. UI не отправляет изменения без
  отдельного подтверждения, после конфликта/неизвестного результата
  требует обновления и повторной проверки; введённое значение сохраняется.
- Ledger по-прежнему использует policy -> Account -> quota -> reservation.
  Admin writes получают exclusive policy lock, reads — shared; для reads
  два Account при необходимости блокируются в порядке UID. Изменение
  значения и запись `media_quota_audit` происходят атомарно. Реестр хранит
  только scope, actor/target Account UID, прежний/новый размер, время и
  монотонный UID; аудит не содержит файлов, путей или contents.
  Повтор текущей ревизии с тем же лимитом — no-op; stale ABA отклоняется.
  В ответе — последние 20 событий текущего scope; записи не удаляются через
  API. FK actor/target SET NULL при удалении Account; scope не меняется.
- Миграция `d9u3w8x88008` после `c8t2v7w77007` только создаёт audit,
  не изменяет существующий default NULL или individual values.
  Downgrade при наличии audit отклоняется. Никаких автоматических
  изменений лимитов, перерасчёта used/reserved, отзыва допущенных резервов,
  удаления объектов, переработки storage и легаси-вложений.

Проверки: `test_media_quota_admin_contract`,
`PUBCHAT_MEDIA_QUOTA_POSTGRES=1 python -m unittest tests.test_media_quota_admin_postgres_integration -v`
на изолированной БД. Два реальных admin соединения — конкурентное
изменение, ABA, rollback, scoped audit, отзыв роли в ожидании policy lock,
точные BIGINT, отсутствие пересчёта pending/committed bytes. Браузерный
`media-quota-admin.spec.mjs` выполняет глобальную мутацию один раз в двух
независимых синтетических Chromium context 1440/390 px: обычный
пользователь/модератор 403, два admin, конфликт и явный повтор, выбор
Account через существующую карточку, лимит 0/наследование, отзыв роли.
Не запускать тест на боевой БД. При интеграции с #210 сохранить обе
вставки компонента в существующие AdminOperationsView / AdminProfileView
и все additive CI test commands. #135 остаётся открыт.
