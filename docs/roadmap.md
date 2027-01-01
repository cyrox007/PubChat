# Дорожная карта PubChat

**Срез 30 декабря 2026 г. (финальная программа 0.6–1.0)** · [Состояние трёх клиентов](cross-client-delivery-status.md) · [История этапов](roadmap-history.md) · [Версии](../CHANGELOG.md) · [Идеи для проверки](living-spaces-proposals.md)

PubChat помогает человеку найти компанию по интересам, войти в разговор и встретиться снова. Главная единица продукта — живое пространство. Пользователь выбирает образ, круг общения и доступность. [Продуктовые принципы](product-concept.md) действуют и в личном чате, и в ленте, и в играх.

## Ближайшая работа

**Цель владельца 30.12.2026: довести уже согласованную программу до полноценного стабильного 1.0, конкурентного по визуальному и функциональному качеству.** Не расширять объём автоматически. Galaxy — ориентир живых комнат, знакомств и самовыражения; Telegram — развитой переписки, групп, медиа и звонков; WhatsApp — надёжной многоплатформенной связи и приватности; MAX — доступности и базовых сценариев. ICQ завершила работу и остаётся историческим ориентиром простоты, а не текущим сервисом. Источники ориентиров: [Galaxy](https://galaxy.mobstudio.ru/), [Telegram FAQ](https://telegram.org/faq/), [WhatsApp — сообщества](https://faq.whatsapp.com/495856382464992/), [MAX](https://help.max.ru/help/about/ustanovka_i_registraciya_v_max/chto_takoe_max), [ICQ](https://icq.com/desktop/ru). Не копировать чужие бренды, платёжные системы и механики платной социальной власти. Источник продуктового объёма — [наша концепция](product-concept.md), утверждённые [восемь досок](DESIGN_REFERENCE_2026-10-18.md), [UI kit](ui-ux-kit.md), [медиаплатформа](social-content-media-platform-v1.md) и [спецификация модерации](unified-content-moderation-v2.md).

### Фактическая точка отсчёта

- Основная Web/backend ветка [17efca56](https://github.com/cyrox007/PubChat/commit/17efca56faf2c39fed344557040a561faec63a5d), [CI 4/4](https://github.com/cyrox007/PubChat/actions/runs/52828805683), установленный релиз 0.6.30-alpha.1. PostgreSQL/Redis readiness, миграция и публичные assets проверены. [#198](https://github.com/cyrox007/PubChat/pull/198), [#204](https://github.com/cyrox007/PubChat/pull/204), [#209](https://github.com/cyrox007/PubChat/pull/209), объединённый [#200](https://github.com/cyrox007/PubChat/pull/200) и его исходные PR вошли в production. #181: владелец подтвердил отправку изображения с физического iPhone и получение на Android; локально проверены три клиента, один потерянный ACK, повтор без дубликата, новый билет и сохранность остальных соединений. Длительная физическая приёмка и установленная PWA остаются отдельно.
- Android основная ветка [4bcb6839](https://github.com/cyrox007/PubChat-Android/commit/4bcb683936735eb9867e228026bfcfe8741bca50), [CI основной ветки](https://github.com/cyrox007/PubChat-Android/actions/runs/52587249199). [#110](https://github.com/cyrox007/PubChat-Android/pull/110) и объединённый [#113](https://github.com/cyrox007/PubChat-Android/pull/113) приняты и слиты; объединённый [#102](https://github.com/cyrox007/PubChat-Android/pull/102) с #114 ещё открыт, исправляется P1 окончательного отказа после локального сбоя. Ранее установленная debug-сборка не подтверждает приёмку нового HEAD.
- Текущие отдельные кандидаты Web [#210](https://github.com/cyrox007/PubChat/pull/210) (админка) и [#211](https://github.com/cyrox007/PubChat/pull/211) (самостоятельная обработка фото без CDN, тест #181) не объявлять выпущенными, пока не пройдут CI, независимое ревью и разрешённую выкладку. Для статусов и доказательств использовать [реестр](cross-client-delivery-status.md) и текущие PR.
- Нативный iOS остаётся отдельной линией. Ближайший проверяемый канал iPhone — Safari и установленная PWA; не считать их подтверждением нативного iOS. 

### Последовательность завершения согласованной программы

Работа идёт по существующим задачам, один завершённый пользовательский срез за раз. Если независимый срез не зависит от заблокированного провайдера/устройства, брать его сразу; не создавать дублирующий модуль и не ждать нового общего указания. Ревью, точный CI, выпуск и физическая приёмка — разные состояния. Не закрывать эпик из-за зелёного CI отдельного дочернего PR.

| Очередь | Существующие задачи и документы | Критерий окончания |
| --- | --- | --- |
| 1. 0.6.x: надёжность переписки | [#181](https://github.com/cyrox007/PubChat/issues/181), [#194](https://github.com/cyrox007/PubChat/issues/194), [#211](https://github.com/cyrox007/PubChat/pull/211), [Android #102](https://github.com/cyrox007/PubChat-Android/pull/102), [#169](https://github.com/cyrox007/PubChat/issues/169), [#187](https://github.com/cyrox007/PubChat/issues/187), [#189](https://github.com/cyrox007/PubChat/issues/189). Исправить P1/R01 и довести текущие кандидаты. | Отправка текста/фото/голоса/видео, ответ, редактирование, удаление, реакции, пересылка, черновик, подтверждение, история и повтор по прежнему ID; ошибка конкретна, не блокирует новый допустимый ввод, сеть восстанавливается без дубля. На реальных клиентах проверить Safari/PWA/Android, смену сети и фон. |
| 2. 0.6.x: законченный интерфейс | [#194](https://github.com/cyrox007/PubChat/issues/194), [#116](https://github.com/cyrox007/PubChat/issues/116), [#117](https://github.com/cyrox007/PubChat/issues/117), [UX-01](design/ux-01-chat-layout.md), [дизайн-доски](DESIGN_REFERENCE_2026-10-18.md). Первый чат-срез уже интегрирован. | Все пять существующих разделов и состояния восьми досок: компактный чат, единая дизайн-система light/dark, уведомления, поиск, профиль, Spaces/люди/активность, клавиатура и Back, отсутствие перекрытий; реальные 320–430 CSS px, Android 360/412 dp, ПК 1280–1920, 200%, TalkBack/VoiceOver. Снимки настоящих экранов, не макетов. |
| 3. 0.6–0.7: безопасность, аккаунты и уведомления | [#210](https://github.com/cyrox007/PubChat/pull/210), [#144](https://github.com/cyrox007/PubChat/issues/144), [#147](https://github.com/cyrox007/PubChat/issues/147), [#148](https://github.com/cyrox007/PubChat/issues/148), [#151](https://github.com/cyrox007/PubChat/issues/151), [#156](https://github.com/cyrox007/PubChat/issues/156), [#158](https://github.com/cyrox007/PubChat/issues/158), [#112](https://github.com/cyrox007/PubChat/issues/112), [Android #59](https://github.com/cyrox007/PubChat-Android/issues/59), [Android #61](https://github.com/cyrox007/PubChat-Android/issues/61). | Управление аккаунтом/ограничениями/сессиями, жалоба и независимая апелляция с ограничением доступа к данным дела; защищённые DM без downgrade, физическое доверие устройств. Реальный адресный Push, звук ОС и корректный deep link, не массовый трафик комнаты. Исторические логи, платёжные и необратимые операции — по отдельным правилам. |
| 4. 0.7–0.8: люди и живые пространства | [#107](https://github.com/cyrox007/PubChat/issues/107), [#110](https://github.com/cyrox007/PubChat/issues/110), [#122](https://github.com/cyrox007/PubChat/issues/122), [Android #55](https://github.com/cyrox007/PubChat-Android/issues/55), [события](activity-occurrences-v1.md), [раунды/достижения](social-engagement-v2.md), [оформление](product-identity-v1.md). | Найти человека и подходящее сообщество, вступить, участвовать в разговоре/встрече/раунде и вернуться; роли, правила, память, оформление, согласие на DM, блокировки на Account. Не менять модель Persona и не покупать trust. |
| 5. 0.8: социальная медиаплатформа | [#134](https://github.com/cyrox007/PubChat/issues/134) → [#135](https://github.com/cyrox007/PubChat/issues/135) → [#136](https://github.com/cyrox007/PubChat/issues/136) → [#137](https://github.com/cyrox007/PubChat/issues/137). Локальный адаптер и quota ledger уже слиты; начать с безопасной интеграции хранилища и жизненного цикла, а не с новой ленты поверх неготовых медиа. | S3-compatible + локальная реализация, Account quota, атомарные резервы, API/ACL, quarantine, lifecycle, refund/reconciliation; затем публикация текста/фото/альбомов от Persona, реакция/комментарий/сохранение и лента подписок/друзей. |
| 6. 0.9: звонки, медиа, самовыражение | [звонки и медиа](messaging-media-calls.md), [#138](https://github.com/cyrox007/PubChat/issues/138)–[#141](https://github.com/cyrox007/PubChat/issues/141), [#149](https://github.com/cyrox007/PubChat/issues/149), [подарки](creator-support-v1.md). | Аудио/видеозвонок с проверкой доступа, реальная работа Wi-Fi ↔ cellular/NAT/TURN, честная граница E2EE; граффити, видео, разрешённая музыка, Stories/Highlights и Reels, права/обработка/квоты/модерация. Экономика только после оценки инфраструктуры и отдельного решения. |
| 7. 1.0: приёмка и выпуск | [#142](https://github.com/cyrox007/PubChat/issues/142), [#152](https://github.com/cyrox007/PubChat/issues/152), [готовность к бете](#готовность-к-бете), [release checklist](release-checklist.md). | Согласованные пользовательские сценарии работают с одинаковыми правами на целевых клиентах, P0/P1 устранены, физические устройства и ошибки проверены, длительная нагрузка, восстановление из резервной копии и эксплуатация подтверждены. Не обещать 1.0 по одному успешному CI. |

Для каждого конкретного среза приложить фактические показатели (задержка открытия/отправки/reconnect, доля ошибок, дубли, нагрузка и расход медиа) в одинаковых сценариях до/после; фиксировать устройство, сеть и исходные условия. Бюджет и размер нагрузки выбрать по реальной мощности, не по формальным обещаниям конкурентов. Функции, которых нет в утверждённой очереди, обсуждаются отдельно. Обслуживание веток — [#163](https://github.com/cyrox007/PubChat/issues/163); сверять историю и зависимости перед удалением.

## Публикации и медиа

**План публичных сценариев; два инфраструктурных среза уже интегрированы, сквозной сценарий ещё не реализован.** [Техническое/продуктовое ТЗ](social-content-media-platform-v1.md) и [Epic #134](https://github.com/cyrox007/PubChat/issues/134) закрепляют личную стену каждого пользователя/Persona, домашнюю ленту подписок/друзей/рекомендаций, посты (текст, картинки, смешанные карусели, **граффити с рисовалкой**, видео, музыка/аудио), Stories, Highlights и Reels.

**S3 и персональные квоты являются первыми архитектурными зависимостями, а не необязательными оптимизациями.** Первый технический срез #135.1 предоставляет локальный адаптер закрытых объектов с проверкой метаданных (см. [спецификацию](social-content-media-platform-v1.md#технический-этап-1351--локальный-адаптер-байтов)); Квоты интегрированы в #200 и миграция применена; связка с API, S3 и весь пользовательский сценарий остаются запланированы. MediaService должен поддерживать S3-compatible провайдеров и локальную development-реализацию; настройка глобальной квоты и индивидуального override **на Account**, единые лимиты для всех Persona, атомарная резервация байтов при конкурентных/multipart загрузках, статусы обработки, защита доступа, очистка и инвентаризация объекта. Аналог Notes quota **по принципам**, без слепого переноса числовых ограничений на видео и музыку. Учитывать права на музыку, контентную модерацию, стоимость egress/CDN и физическую QA.

**Порядок:** [#135 storage/quotas](https://github.com/cyrox007/PubChat/issues/135) → [#136 posts/wall](https://github.com/cyrox007/PubChat/issues/136) → [#137 home feed](https://github.com/cyrox007/PubChat/issues/137); затем [#138 graffiti](https://github.com/cyrox007/PubChat/issues/138), [#139 video/music](https://github.com/cyrox007/PubChat/issues/139), [#140 Stories](https://github.com/cyrox007/PubChat/issues/140), [#141 Reels](https://github.com/cyrox007/PubChat/issues/141) и [#142 cross-client acceptance](https://github.com/cyrox007/PubChat/issues/142). Разработка по API vertical slices, а не по разрозненным экранам. Уже открытые P0 (native E2EE, Safety Center) остаются P0 и не закрываются добавлением этого scope.

В рабочий релиз вошли два технических изменения по [#135](https://github.com/cyrox007/PubChat/issues/135), которые не закрывают #135:
- [PR #196](https://github.com/cyrox007/PubChat/pull/196) — локальный адаптер закрытых объектов для разработки, без Account-квот, lifecycle, S3 и публичного доступа.
- [PR #200](https://github.com/cyrox007/PubChat/pull/200) — внутренний транзакционный сервис политики/override и durable резервов Account, общих для его Persona; атомарный допуск, идемпотентность, подтверждение проверенного размера, освобождение/истечение, ограниченная очистка. Добавлены модели и миграция b7s1u6v66006, применённая на рабочем релизе; отдельная проверка PostgreSQL. [Спецификация и ограничения quota-ledger](media-account-quota-v1.md) доступны в основной ветке; нет HTTP/admin/worker, S3, реального процесса загрузки, миграции прежних данных и активации production.

Следующие условия: оба среза приняты и включены в #200. Истории PR сохранены, обе технические спецификации в main, storage ещё не подключён к ledger. Нужны проверка storage metadata, caller/ACL, admin audit, MediaAsset lifecycle и возврат списанных байтов, S3-compatible интеграция, multipart, карантин/сканирование, инвентаризация/сверка/очистка и legacy migration, затем end-to-end и физическая приёмка. Существующие вложения чатов продолжают работать по своему контракту; #135 остаётся открытой.

## Этапы продукта

Номер в [VERSION](../VERSION) — `0.6.30-alpha.1`. Он обозначает техническую веху. Часть функций последующих этапов уже есть в основных ветках. Решения от 18 и 20 октября сохраняют силу. Даты релизов не назначены.

| Этап | Пользовательский результат | Оставшиеся условия |
| --- | --- | --- |
| 0.6.x · Надёжность | Вход, сообщения и восстановление связи предсказуемы | Проверки выше и [готовность к бете](#готовность-к-бете) |
| 0.7 · Люди и образы | Найти собеседника, выбрать доступность, разрешить или запретить личный контакт | [#107](https://github.com/cyrox007/PubChat/issues/107) — публичная адресация образов и авторство. [#110](https://github.com/cyrox007/PubChat/issues/110) — проверить поиск, срок доступности, изменение согласия, блокировку и отзыв доступа между клиентами. |
| 0.8 · Жизнь пространств | Найти встречу, вступить, поучаствовать и вернуться | [#122](https://github.com/cyrox007/PubChat/issues/122) — проверить развёртывание категорий. [Android #55](https://github.com/cyrox007/PubChat-Android/issues/55) — подтвердить приглашения на устройствах. Довести участие в Space и приглашения на iOS, повторяющиеся встречи, ответы, напоминания и игровые раунды до общего поведения. |
| 0.8 · Публикации | Опубликовать текст или фото от выбранного образа для своей аудитории | Общее хранилище и квоты, стена, смешанные публикации, реакции, комментарии, лента друзей и подписок с проверкой доступа |
| 0.9 · Общение и медиа | Звонки, уведомления, управление сеансами, безопасность, достижения, самовыражение | Паритет звонков и прав, граффити, видео, музыка, Stories на 24 часа, Highlights, Reels, рекомендации, экономика продукта |
| 1.0 · Стабильный выпуск | В Web/PWA, Android и iOS одинаково доступны согласованные сценарии и одинаково соблюдаются ограничения | Подписанные сборки, реальные устройства, проверенная совместимость API и данных, модерация, сопровождение и финансирование |

## Модерация и защита участников

[План модерации](unified-content-moderation-v2.md) · [#144](https://github.com/cyrox007/PubChat/issues/144). Общие правила применяются последовательно к доступным серверу данным.

1. **Словари и проверка до публикации.** [#145](https://github.com/cyrox007/PubChat/issues/145) — сверить версии правил, исключения, предпросмотр и откат. [#146](https://github.com/cyrox007/PubChat/issues/146) — завершить покрытие создания, правок, цитат, пересылок и подписей в HTTP и WebSocket. Теневой режим фиксирует предполагаемую реакцию. [PR #202](https://github.com/cyrox007/PubChat/pull/202) — интегрированный ограниченный dry-run сравнения активных и черновых правил на придуманных примерах, не активация фильтрации. Решение о применении правил требует отдельной проверки ложных срабатываний.
2. **Жалобы.** [#147](https://github.com/cyrox007/PubChat/issues/147) — действие из конкретного сообщения, минимально необходимый контекст и журнал доступа. [#148](https://github.com/cyrox007/PubChat/issues/148) — при сквозном шифровании только добровольно выбранные заявителем материалы с показом перед отправкой.
3. **Медиа.** [#149](https://github.com/cyrox007/PubChat/issues/149) — карантин и проверка изображений, граффити, видео и звука до публичного показа. Общая зависимость с медиаплатформой.
4. **Работа модератора.** [#150](https://github.com/cyrox007/PubChat/issues/150) — контролируемые подсказки ИИ. [#151](https://github.com/cyrox007/PubChat/issues/151) — рабочая панель, разграничение прав, аудит и апелляции; интегрированный [PR #201](https://github.com/cyrox007/PubChat/pull/201) изолирует состояние и действия UI по активному делу, не завершает всю панель. [#152](https://github.com/cyrox007/PubChat/issues/152) — сквозная проверка всех клиентов. Серьёзные санкции принимает уполномоченный человек.

## Готовность к бете

Ориентир `0.9.0-beta.1`. До публичной беты пройти критические сценарии в условиях, близких к рабочим, устранить известные блокирующие P0/P1 и приложить результаты. [История](roadmap-history.md) описывает уже выполненные технические этапы.

| Направление | Что ещё подтвердить |
| --- | --- |
| 6.1–6.2 · Данные и связь | Репетиция миграции и восстановления на обезличенной копии, время восстановления и допустимая потеря данных. Длительная нагрузка, массовое переподключение, насыщение пулов, переключение Sentinel и отставание реплик. |
| 6.3–6.4 · Доставка и поиск | Телеметрия провайдеров почты и push, повторная доставка без дублей под нагрузкой. Задержки поиска на большой выборке, сохранение фильтров и приватности. |
| 6.5–6.6 · Защита и эксплуатация | Проверки блокировок и конфиденциальности журналов. Для новых типов файлов — сканирование, безопасная обработка и правила выдачи ссылок. Оповещения об отказах, инструкции дежурному, репетиция отката, шифрование, сроки и отдельное хранение резервных копий. |
| 6.7 · Доступность | Вход и переписка при узком окне, масштабе 200%, без мыши и с экранными дикторами TalkBack/VoiceOver. Проверить физические Android, iPhone/iPad с установленной PWA, разрешениями и отключённой сетью. |
| 6.8 · Помощь и модерация | Жалоба → разбор → решение в пределах полномочий → применение → аудит и уведомление → независимая апелляция и отмена. Проверить массовые приглашения, нежелательные контакты, входы и выходы, очередь жалоб, отказ ИИ и инфраструктуры. |
| 6.9 · Устойчивость | Оценить затраты на активный Account, сообщение и ГБ. Учесть вычисления, трафик, хранение, рассылки, резервирование, наблюдение, поддержку и модерацию. Определить месячный бюджет с резервом и проверить одну-две гипотезы оплаты. |

Для автоматических временных ограничений нужны [размеченные людьми наблюдения](protective-hold-calibration-v1.md), отдельное эксплуатационное решение и проверка реальных сроков хранения снимков у провайдера. До этого автоматическое применение остаётся выключенным. Проверить также срок хранения материалов дела, удаление, экспорт и обезличивание.

**Бесплатное ядро** включает общение, участие, приватность, блокировки, восстановление доступа, жалобы и апелляции. Для Plus оценить оформление и дополнительные лимиты хранения. Измерять готовность платить, удержание, отток и выручку без давления на пользователей. Перед платежами отдельно проверить права, возвраты, комиссии, чеки, налоги, защиту от мошенничества и учёт. Поддержку авторов и дополнительные инструменты сообществ оценивать отдельно. Проверять учёт выручки без хранения лишних платёжных данных. Права на оформление и ресурсы хранить отдельно от ролей. Продажа влияния запрещена.

## Как обновлять карту

Менять очередь при смене приоритета, зависимости или критерия готовности. В [реестре](cross-client-delivery-status.md) отражать конкретные PR, проверки и оставшийся пробел. Выпущенные изменения описывать в [CHANGELOG](../CHANGELOG.md). [Предложения для Spaces](living-spaces-proposals.md) попадают в очередь только после решения владельца.

## Постоянные инварианты

<details>
<summary>Права, хранение, доставка и эксплуатация</summary>

- Account != Persona.
- Personal posts/stories/reels are Account-owned and Persona-authored; storage quota is Account-level, not one quota per Persona.
- S3 object presence or a client-side file reference is not proof of a publishable asset; server-confirmed upload, scanning, quota and access state are required.
- Feed ranking, delivery URLs and CDN caches must not bypass visibility/blocks/moderation.
- Expiring a Story removes authorization to view even if object cleanup and backups have not yet completed.
- Reputation/achievement != Permission.
- Space moderator != Platform moderator.
- Деньги не покупают trust/moderation authority.
- Платный entitlement не расширяет privacy/access/abuse permissions.
- Account block нельзя обойти другой Persona.
- Discovery ranking не расширяет eligibility/privacy и не покупается gift/support.
- PostgreSQL — durable source of truth; Redis — ephemeral realtime/presence/context layer.
- Production realtime не использует silent process-local fallback.
- Redis recovery/failover не требует process restart и не превращает async-replicated ephemeral state в durable guarantee.
- Slow realtime consumer не блокирует fan-out другим соединениям.
- Личное письмо о непрочитанном относится к Messenger. Адресные ответы в Space допускают отдельное уведомление с учётом согласия и текущего контекста. Обычный трафик комнаты не рассылается всем участникам.
- Active context подавляет duplicate UX, но не является authorization state.
- Notification routing не расширяет block/privacy/visibility.
- External delivery ledger не хранит private message text или destination email.
- Web Push payload не хранит/не раскрывает private message body или sender identity; VAPID private key остаётся server-only.
- Background scheduler не запускается внутри каждого web worker.
- Service worker не является storage для auth/private API data.
- Production listener принадлежит process manager/systemd; routine deploy rolling, frontend publish staged.
- Rolling deploy требует expand/contract-compatible schema changes.
- Moderation decision имеет scope/reason/audit trail и не покупается за деньги.
- Platform queue access не означает право на sanction actions: issue/revoke/appeal review разделены explicit permissions и authority checks.
- `account.access` является elevated platform-only capability; он не отменяет право пользователя увидеть причину и подать appeal.
- AI moderation не является источником punitive authority в beta baseline.
- Deterministic profanity/phrase policy and AI scan never widen Account authority or read secret E2EE message plaintext; participant-disclosed E2EE evidence requires informed consent.
- Moderator evidence is case-bound: reported source and least necessary authorized context, no unrestricted DM history or hidden decryption.
- No post/Story/Reel/media becomes publicly available before the configured quarantine/scan/permission gates pass.
- Communication quality first; никакой тюремной терминологии.
- SPA — первый клиент, contracts reusable для Android/iOS.

</details>
