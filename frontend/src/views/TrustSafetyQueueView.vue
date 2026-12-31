<template>
	<main class="ts-shell">
		<header class="ts-hero">
			<div>
				<span class="eyebrow">Trust & Safety</span>
				<h1>Очередь жалоб платформы</h1>
				<p>Разбор жалоб платформы, отдельно от модерации пространств.</p>
			</div>
			<div class="hero-note"><i class="fas fa-shield-halved"></i><span>Только пожалованный материал после claim. Каждый просмотр аудируется; доступа к истории личной переписки нет.</span></div>
		</header>


		<section class="queue-navigation" aria-label="Разделы жалоб">
			<div class="queue-switch" role="group" aria-label="Активные жалобы или архив">
				<button class="ui-button ui-button--ghost" type="button" :aria-pressed="!archive" @click="setArchive(false)">Активные жалобы</button>
				<button class="ui-button ui-button--ghost" type="button" :aria-pressed="archive" @click="setArchive(true)">Архив жалоб</button>
			</div>
			<section class="filters" aria-label="Фильтры очереди">
				<label>Статус<select v-model="filters.status" @change="applyQueueFilters"><template v-if="archive"><option value="resolved">Решено</option><option value="dismissed">Закрыто без действия</option></template><template v-else><option value="">Активные</option><option value="triage">Новые</option><option value="in_review">В работе</option><option value="escalated">Эскалация</option></template></select></label>
				<label>Приоритет<select v-model="filters.priority" @change="applyQueueFilters"><option value="">Любой</option><option value="high">Высокий</option><option value="normal">Обычный</option><option value="low">Низкий</option></select></label>
				<label>Категория<select v-model="filters.category" @change="applyQueueFilters"><option value="">Все категории</option><option v-for="(label, code) in categoryLabels" :key="code" :value="code">{{ label }}</option></select></label>
				<label v-if="!archive">Назначение<select v-model="filters.assigned" @change="applyQueueFilters"><option value="any">Все</option><option value="unassigned">Свободные</option><option value="mine">Мои</option></select></label>
				<button class="ui-button ui-button--ghost" type="button" :disabled="loading" @click="refreshAll"><i class="fas fa-rotate"></i> Обновить</button>
			</section>
		</section>

		<section v-if="notice" class="notice" :class="`notice--${notice.type}`" role="status">{{ notice.message }}</section>

		<div class="workspace">
			<section class="queue-panel" aria-label="Список жалоб" :aria-busy="loading">
				<div v-if="loading" class="state" role="status">Загружаем очередь…</div>
				<div v-else-if="queueError" class="state" role="alert"><strong>{{ queueError }}</strong><button v-if="canModerate" class="ui-button ui-button--ghost" type="button" @click="loadQueue()">Повторить</button></div>
				<template v-else>
					<p class="queue-count" role="status">Найдено: <strong>{{ total }}</strong><span v-if="reports.length"> · {{ offset + 1 }}–{{ offset + reports.length }}</span></p>
					<div v-if="!reports.length" class="state"><strong>{{ archive ? 'Архив пуст' : 'Очередь пуста' }}</strong><span>По выбранным фильтрам жалоб нет.</span></div>
					<button v-for="report in reports" :key="report.uid" type="button" class="report-card" :class="{ active: selected?.uid === report.uid }" :aria-current="selected?.uid === report.uid ? 'true' : undefined" @click="selectReport(report)">
						<span class="priority" :class="`priority--${report.priority}`">{{ priorityLabel(report.priority) }}</span>
						<span class="report-copy"><strong>{{ categoryLabel(report.category) }}</strong><span>{{ sourceLabel(report.source_type) }} · {{ report.target?.display_name || report.target?.handle || 'Account' }}</span><small>{{ statusLabel(report.status) }}<template v-if="!archive"> · {{ assignmentLabel(report) }}</template></small><small>{{ archive ? 'Закрыто: ' + formatDate(report.resolved_at || report.updated_at) : 'В очереди: ' + queueAgeLabel(report.created_at) }}</small></span>
						<i class="fas fa-chevron-right" aria-hidden="true"></i>
					</button>
					<nav v-if="total > pageSize" class="queue-pagination" aria-label="Страницы жалоб">
						<button class="ui-button ui-button--ghost" type="button" :disabled="offset === 0" @click="changePage(-1)">Назад</button>
						<button class="ui-button ui-button--ghost" type="button" :disabled="offset + reports.length >= total" @click="changePage(1)">Далее</button>
					</nav>
				</template>
			</section>

			<section class="review-panel">
				<div v-if="!selected" class="state state--review"><i class="fas fa-shield"></i><strong>Выберите жалобу</strong><span>{{ archive ? 'В архиве можно просмотреть только итог жалобы.' : 'Evidence не загружается до того, как вы возьмёте жалобу в работу.' }}</span></div>
				<template v-else>
					<header class="review-head">
						<div><span class="eyebrow">{{ sourceLabel(selected.source_type) }}</span><h2>{{ categoryLabel(selected.category) }}</h2><p v-if="selectedOpen">{{ selected.description || 'Без комментария пользователя.' }}</p></div>
						<span class="status-pill">{{ statusLabel(selected.status) }}</span>
					</header>

					<section v-if="!selectedOpen" class="decision archive-summary">
						<h3>Итог жалобы</h3><span>Закрытая жалоба · только просмотр</span>
						<p>{{ selected.public_explanation || 'Пояснение отсутствует.' }}</p>
						<small>{{ formatDate(selected.resolved_at || selected.updated_at) }}</small>
					</section>
					<div v-if="selectedOpen" class="review-actions">
						<button v-if="!selected.assigned_to_account_uid" class="ui-button" type="button" :disabled="busy" @click="claim">Взять в работу</button>
						<button v-else-if="ownsSelected && selected.status === 'in_review'" class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="release">Освободить</button>
						<button v-if="ownsSelected" class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="loadEvidence">Показать evidence</button>
					</div>

					<section v-if="ownsSelected && evidence" class="evidence">
						<header><strong>Пожалованный объект</strong><span>{{ evidence.available ? 'Доступен' : 'Больше недоступен' }}</span></header>
						<template v-if="evidence.persona"><strong>{{ evidence.persona.display_name || evidence.persona.handle }}</strong><p>@{{ evidence.persona.handle }}</p><p>{{ evidence.persona.bio || 'Описание отсутствует.' }}</p></template>
						<template v-else-if="evidence.message">
							<div class="message-evidence"><small>{{ formatDate(evidence.message.created_at) }}</small><p>{{ evidence.message.content || `[${evidence.message.content_type}]` }}</p></div>
							<div v-if="evidenceMediaFiles.length" class="media-review">
								<div class="media-review__head"><strong>Вложения жалобы</strong><span>Quarantine скрывает файл из публичного /uploads, но сохраняет evidence copy.</span></div>
								<article v-for="(file, index) in evidenceMediaFiles" :key="`${index}-${file.url || file.name || 'attachment'}`" class="media-review__item">
									<div><strong>{{ file.name || `Вложение ${index + 1}` }}</strong><span>{{ file.type || 'unknown type' }} · {{ mediaStatusLabel(mediaRecordFor(index)?.status || file.moderation_status) }}</span><small v-if="mediaRecordFor(index)?.purged_at">Private evidence expired {{ formatDate(mediaRecordFor(index).purged_at) }}</small><small v-else-if="mediaRecordFor(index)?.retention_due_at">Retention due {{ formatDate(mediaRecordFor(index).retention_due_at) }}; active review/appeal can defer cleanup.</small></div>
									<div v-if="ownsSelected" class="review-actions">
										<button v-if="!mediaRecordFor(index) || mediaRecordFor(index)?.status === 'restored'" class="ui-button ui-button--ghost" type="button" :disabled="mediaBusy || mediaReason.trim().length < 3" @click="quarantineMedia(index)">Карантин</button>
										<button v-if="mediaRecordFor(index)?.status === 'quarantined'" class="ui-button ui-button--ghost" type="button" :disabled="mediaBusy" @click="restoreMedia(mediaRecordFor(index))">Восстановить</button>
										<button v-if="mediaRecordFor(index)?.status === 'quarantined'" class="ui-button ui-button--ghost" type="button" :disabled="mediaBusy || mediaReason.trim().length < 3" @click="removeMedia(mediaRecordFor(index))">Удалить из выдачи</button>
									</div>
								</article>
								<label v-if="ownsSelected">Причина действия<textarea v-model.trim="mediaReason" maxlength="1000" rows="2" placeholder="Почему вложение нужно скрыть или удалить"></textarea></label>
							</div>
							<small>{{ evidence.context_policy === 'reported_message_only' ? 'Показано только пожалованное сообщение, без истории диалога.' : '' }}</small>
						</template>
					</section>

					<section v-if="ownsSelected && aiVisible" class="ai-panel">
						<header class="section-head">
							<div><span class="eyebrow">AI copilot</span><h3>Помощник модератора</h3></div>
							<span>Рекомендация справочная. AI не может применить санкцию, снять её или решить апелляцию.</span>
						</header>
						<div class="action-note">
							<span v-if="aiConfig.enabled">Провайдер получает только пожалованный объект без Account ID, handle и истории диалога.</span>
							<span v-else>AI-провайдер сейчас отключён в конфигурации среды.</span>
							<button v-if="aiConfig.enabled" class="ui-button ui-button--ghost" type="button" :disabled="aiBusy || busy" @click="requestAIAssessment">
								{{ aiBusy ? 'Анализируем…' : 'Запросить AI-анализ' }}
							</button>
						</div>
						<div v-if="aiAssessments.length" class="restriction-history">
							<article v-for="item in aiAssessments" :key="item.uid" class="restriction-row">
								<div>
									<strong>{{ aiSeverityLabel(item.severity) }} · уверенность {{ item.confidence_percent }}%</strong>
									<span>{{ categoryLabel(item.category) }} · {{ aiActionLabel(item.recommended_action) }}</span>
									<small>{{ item.summary }}</small>
									<small v-if="item.suggested_capability">Предложение: {{ capabilityLabel(item.suggested_capability) }} · {{ aiDurationLabel(item.suggested_duration_minutes) }}</small>
									<small>Почему: {{ item.rationale }}</small>
									<small>Результат модератора: {{ aiOutcomeLabel(item.outcome) }}</small>
								</div>
								<div v-if="item.outcome === 'not_used'" class="review-actions">
									<button v-if="item.recommended_action === 'temporary_restriction'" class="ui-button ui-button--ghost" type="button" :disabled="aiBusy || busy" @click="useAISuggestion(item, 'accepted')">Принять как черновик</button>
									<button v-if="item.recommended_action === 'temporary_restriction'" class="ui-button ui-button--ghost" type="button" :disabled="aiBusy || busy" @click="useAISuggestion(item, 'modified')">Взять за основу</button>
									<button class="ui-button ui-button--ghost" type="button" :disabled="aiBusy || busy" @click="recordAIOutcome(item, 'rejected')">Отклонить</button>
								</div>
							</article>
						</div>
					</section>

					<section v-if="ownsSelected && selected.target?.account_uid" class="restriction-panel">
						<header class="section-head">
							<div><span class="eyebrow">Platform action</span><h3>Ограничить конкретную возможность</h3></div>
							<span>Иерархия и полномочия проверяются сервером.</span>
						</header>

						<form class="restriction-form" @submit.prevent="createRestriction">
							<div class="restriction-grid">
								<label>Возможность
									<select v-model="restriction.capability" required>
										<option v-for="capability in restrictionCapabilities" :key="capability" :value="capability">{{ capabilityLabel(capability) }}</option>
									</select>
								</label>
								<label>Область
									<select v-model="restriction.scope_type">
										<option value="platform">Вся платформа</option>
										<option v-if="selected.source_space_uid" value="space">Только это пространство</option>
									</select>
								</label>
								<label>Срок
									<select v-model="restriction.duration">
										<option value="60">1 час</option>
										<option value="1440">24 часа</option>
										<option value="10080">7 дней</option>
										<option value="43200">30 дней</option>
										<option value="permanent">Без срока · повышенные права</option>
									</select>
								</label>
								<label>Reason code<input v-model.trim="restriction.reason_code" maxlength="48" required pattern="[a-z0-9_.-]+" placeholder="dm_abuse"></label>
							</div>
							<label>Пояснение пользователю<textarea v-model.trim="restriction.public_explanation" maxlength="1000" rows="3" required placeholder="Какая возможность ограничена и почему. Это увидит пользователь."></textarea></label>
							<div class="action-note"><span>Выдаются только ограничения, которые уже реально проверяются backend. Бессрочная санкция потребует отдельного permission.</span><button class="ui-button" type="submit" :disabled="busy || !restrictionCapabilities.length || restriction.public_explanation.length < 3">Применить ограничение</button></div>
						</form>

						<div v-if="targetRestrictions.length" class="restriction-history">
							<h4>Ограничения Account</h4>
							<article v-for="item in targetRestrictions" :key="item.uid" class="restriction-row">
								<div><strong>{{ capabilityLabel(item.capability) }}</strong><span>{{ restrictionScopeLabel(item) }} · {{ restrictionStatusLabel(item.status) }}</span><small>{{ item.expires_at ? `до ${formatDate(item.expires_at)}` : 'без срока' }} · {{ item.public_explanation }}</small></div>
								<button v-if="item.status === 'active'" class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="startRevoke(item.uid)">Снять</button>
							</article>
							<form v-if="revokeUid" class="revoke-form" @submit.prevent="revokeRestriction">
								<label>Причина снятия<textarea v-model.trim="revokeReason" maxlength="1000" rows="2" required placeholder="Почему ограничение снимается"></textarea></label>
								<div><button type="button" class="ui-button ui-button--ghost" @click="cancelRevoke">Отмена</button><button type="submit" class="ui-button" :disabled="busy || revokeReason.length < 3">Подтвердить снятие</button></div>
							</form>
						</div>
					</section>

					<form v-if="ownsSelected && ['in_review', 'escalated'].includes(selected.status)" class="decision" @submit.prevent="decide">
						<h3>Решение по triage</h3>
						<div class="decision-grid">
							<label>Статус<select v-model="decision.status"><option value="resolved">Решено</option><option value="dismissed">Закрыть без действия</option><option value="escalated">Требуется platform action</option></select></label>
							<label>Код<select v-model="decision.resolution_code"><option value="handled">Обработано</option><option value="no_violation">Нарушение не подтверждено</option><option value="insufficient_context">Недостаточно контекста</option><option value="duplicate">Дубликат</option><option value="needs_platform_action">Нужно действие платформы</option><option value="other">Другое</option></select></label>
						</div>
						<label>Пояснение пользователю<textarea v-model.trim="decision.public_explanation" maxlength="1000" rows="3" required placeholder="Кратко и понятно: что произошло с жалобой. Это увидит отправитель."></textarea></label>
						<button class="ui-button" type="submit" :disabled="busy || decision.public_explanation.length < 3">Сохранить решение</button>
					</form>

					<section v-if="ownsSelected && audit.length" class="audit"><h3>Аудит</h3><div v-for="event in audit" :key="event.uid" class="audit-row"><span>{{ auditLabel(event.event_type) }}</span><small>{{ formatDate(event.created_at) }}</small></div></section>
				</template>
			</section>
		</div>

		<ModerationLexiconPanel />
		<section class="appeal-review operations-panel">
			<header class="section-head">
				<div><span class="eyebrow">Operations</span><h2>Состояние Trust & Safety</h2></div>
				<span>Агрегаты за {{ operationsMetrics?.window_hours || 168 }} ч. без Account ID и содержимого жалоб</span>
			</header>
			<div v-if="metricsLoading" class="state state--compact">Считаем метрики…</div>
			<div v-else-if="operationsMetrics" class="metric-grid">
				<div class="metric-card"><strong>{{ operationsMetrics.queue.open_count }}</strong><span>активных жалоб</span><small>старейшая: {{ durationLabel(operationsMetrics.queue.oldest_age_seconds) }}</small></div>
				<div class="metric-card"><strong>{{ durationLabel(operationsMetrics.queue.average_decision_seconds) }}</strong><span>среднее время решения</span><small>{{ operationsMetrics.queue.resolved_count }} решений в окне</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.appeals.overturn_rate_percent }}%</strong><span>overturn rate</span><small>апелляции, завершённые в окне</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.restrictions.active_automation_holds }}</strong><span>активных auto-hold</span><small>режим {{ automationModeLabel(operationsMetrics.automation.mode) }} · {{ operationsMetrics.automation.hold_minutes }} мин. · ≥{{ operationsMetrics.automation.min_high_signals }} high signals</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.automation.calibration.data_ready ? 'готово' : 'сбор данных' }}</strong><span>калибровка protective holds</span><small>{{ calibrationSummaryLabel(operationsMetrics.automation.calibration) }}</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.ai.outcome_counts.accepted || 0 }} / {{ operationsMetrics.ai.outcome_counts.modified || 0 }} / {{ operationsMetrics.ai.outcome_counts.rejected || 0 }}</strong><span>AI: принято / изменено / отклонено</span><small>AI остаётся advisory-only</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.abuse_signals.open_count }}</strong><span>открытых abuse signals</span><small>{{ operationsMetrics.abuse_signals.status_counts.dismissed || 0 }} dismissed в окне</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.media_retention.due_count }}</strong><span>evidence ждёт expiry</span><small>{{ operationsMetrics.media_retention.purged_count }} очищено · app policy {{ operationsMetrics.media_retention.removed_retention_days }} дн.</small></div>
				<div class="metric-card"><strong>{{ operationsMetrics.media_retention.storage_lifecycle.aligned ? 'согласовано' : 'не подтверждено' }}</strong><span>backup / snapshot retention</span><small>{{ storageLifecycleLabel(operationsMetrics.media_retention.storage_lifecycle) }}</small></div>
			</div>
		</section>

		<section class="appeal-review">
			<header class="section-head">
				<div><span class="eyebrow">Abuse signals</span><h2>Поведенческие сигналы</h2></div>
				<span>{{ abuseSignals.length }} открытых · human labels калибруют shadow policy; shadow не ограничивает пользователей</span>
			</header>
			<div v-if="signalsLoading" class="state state--compact">Загружаем сигналы…</div>
			<div v-else-if="!abuseSignals.length" class="state state--compact"><strong>Открытых сигналов нет</strong><span>Rate-limit и burst-detectors появятся здесь только после достижения порогов.</span></div>
			<div v-else class="restriction-history">
				<article v-for="signal in abuseSignals" :key="signal.uid" class="restriction-row">
					<div>
						<strong>{{ abuseSignalLabel(signal.signal_type) }} · {{ abuseSeverityLabel(signal.severity) }}</strong>
						<span>{{ abuseSurfaceLabel(signal.surface) }} · {{ signal.observed_count }} событий/получателей за {{ abuseWindowLabel(signal.window_seconds) }}</span>
						<small>Account {{ signal.account_uid }} · {{ formatDate(signal.last_seen_at) }}</small>
					</div>
					<div class="review-actions">
						<button class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="reviewSignal(signal, 'reviewed', 'true_positive')">Подтвердить спам</button>
						<button class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="reviewSignal(signal, 'dismissed', 'false_positive')">Ложное срабатывание</button>
						<button class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="reviewSignal(signal, 'reviewed', 'unclear')">Неясно</button>
					</div>
				</article>
			</div>
		</section>

		<section class="appeal-review">
			<header class="section-head">
				<div><span class="eyebrow">Appeals</span><h2>Апелляции на platform-ограничения</h2></div>
				<span>{{ restrictionAppeals.length }} ожидают решения</span>
			</header>
			<div class="appeal-workspace">
				<div class="appeal-list" :aria-busy="appealsLoading">
					<div v-if="appealsLoading" class="state state--compact">Загружаем апелляции…</div>
					<div v-else-if="appealsError" class="state state--compact" role="alert"><strong>{{ appealsError }}</strong><button v-if="canModerate" class="ui-button ui-button--ghost" type="button" @click="loadRestrictionAppeals">Повторить</button></div>
					<div v-else-if="!restrictionAppeals.length" class="state state--compact"><strong>Нет ожидающих апелляций</strong><span>Новые обращения появятся здесь.</span></div>
					<button v-for="appeal in restrictionAppeals" :key="appeal.uid" type="button" :disabled="appealsLoading || !canModerate" class="appeal-card" :class="{ active: selectedAppeal?.uid === appeal.uid }" @click="selectAppeal(appeal)">
						<strong>{{ capabilityLabel(appeal.restriction?.capability) }}</strong>
						<span>{{ appeal.reviewer_account_uid ? 'В работе' : 'Свободна' }} · {{ formatDate(appeal.created_at) }}</span>
					</button>
				</div>
				<div class="appeal-detail">
					<div v-if="!selectedAppeal" class="state state--compact"><i class="fas fa-scale-balanced"></i><strong>Выберите апелляцию</strong></div>
					<template v-else>
						<div class="appeal-detail-head"><div><strong>{{ capabilityLabel(selectedAppeal.restriction?.capability) }}</strong><span>{{ selectedAppeal.restriction?.public_explanation }}</span></div><span class="status-pill">{{ selectedAppeal.reviewer_account_uid ? 'В работе' : 'Ожидает claim' }}</span></div>
						<p class="appeal-body">{{ selectedAppeal.body }}</p>
						<small>Ограничение: {{ selectedAppeal.restriction?.scope_type === 'space' ? 'пространство' : 'вся платформа' }} · {{ selectedAppeal.restriction?.expires_at ? `до ${formatDate(selectedAppeal.restriction.expires_at)}` : 'без срока' }}</small>
						<div class="review-actions">
							<button v-if="canModerate && !selectedAppeal.reviewer_account_uid" class="ui-button" type="button" :disabled="appealBusy || appealsLoading" @click="claimRestrictionAppeal">Взять апелляцию</button>
							<button v-else-if="ownsSelectedAppeal" class="ui-button ui-button--ghost" type="button" :disabled="appealBusy || appealsLoading" @click="releaseRestrictionAppeal">Освободить</button>
						</div>
						<form v-if="ownsSelectedAppeal" class="appeal-decision" @submit.prevent="resolveRestrictionAppeal">
							<label>Решение<select v-model="appealDecision.decision" :disabled="appealBusy || appealsLoading"><option value="uphold">Оставить ограничение</option><option value="overturn">Отменить ограничение</option></select></label>
							<label>Обоснование<textarea v-model.trim="appealDecision.resolution" :disabled="appealBusy || appealsLoading" maxlength="4000" rows="3" required placeholder="Объясните результат независимого пересмотра. Это увидит пользователь."></textarea></label>
							<button class="ui-button" type="submit" :disabled="appealBusy || appealsLoading || appealDecision.resolution.length < 3">Завершить пересмотр</button>
						</form>
					</template>
				</div>
			</div>
		</section>


	</main>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useStore } from 'vuex';

import ModerationService from '@/API/ModerationService';
import { createModerationCaseScope } from '@/utils/moderationCaseScope';
import ModerationLexiconPanel from '@/components/AdminComponents/ModerationLexiconPanel.vue';

const store = useStore();
const reports = ref([]);
const selected = ref(null);
const evidence = ref(null);
const audit = ref([]);
const targetRestrictions = ref([]);
const restrictionCapabilities = ref([]);
const restrictionAppeals = ref([]);
const selectedAppeal = ref(null);
const appealsLoading = ref(true);
const appealsError = ref('');
const appealBusy = ref(false);
const abuseSignals = ref([]);
const signalsLoading = ref(true);
const operationsMetrics = ref(null);
const metricsLoading = ref(true);
const loading = ref(true);
const busy = ref(false);
const notice = ref(null);
const revokeUid = ref(null);
const revokeReason = ref('');
const aiConfig = reactive({ enabled: false, provider: 'disabled', schema_version: 'v1' });
const aiVisible = ref(false);
const aiAssessments = ref([]);
const aiBusy = ref(false);
const mediaRecords = ref([]);
const mediaBusy = ref(false);
const mediaReason = ref('Reported attachment requires moderator review.');
const filters = reactive({ status: '', priority: '', category: '', assigned: 'any' });
const archive = ref(false);
let activeFilters = { ...filters };
let archiveFilters = { status: 'resolved', priority: '', category: '', assigned: 'any' };
const pageSize = 20;
const offset = ref(0);
const total = ref(0);
const queueError = ref('');
const decision = reactive({ status: 'resolved', resolution_code: 'handled', public_explanation: '' });
const restriction = reactive({ capability: '', scope_type: 'platform', duration: '1440', reason_code: '', public_explanation: '' });
const appealDecision = reactive({ decision: 'uphold', resolution: '' });

const releasingUid = ref(null);
const currentRole = computed(() => store.getters.getUser?.global_role || null);
const canModerate = computed(() => ['moderator','admin','superadmin'].includes(currentRole.value));
const currentAccountUid = computed(() => store.getters.getAccount?.uid || store.getters.getUser?.uid || null);
const selectedOpen = computed(() => !archive.value && ['triage', 'in_review', 'escalated'].includes(selected.value?.status));
const ownsSelected = computed(() => Boolean(selectedOpen.value && selected.value?.assigned_to_account_uid && selected.value.assigned_to_account_uid === currentAccountUid.value && ['in_review', 'escalated'].includes(selected.value.status) && selected.value.uid !== releasingUid.value && canModerate.value));
const ownsSelectedAppeal = computed(() => Boolean(canModerate.value && selectedAppeal.value?.status === 'pending' && selectedAppeal.value?.reviewer_account_uid && selectedAppeal.value.reviewer_account_uid === currentAccountUid.value));
const evidenceMediaFiles = computed(() => Array.isArray(evidence.value?.message?.media_metadata?.files) ? evidence.value.message.media_metadata.files : []);
const mediaRecordFor = (index) => mediaRecords.value.find((item) => item.attachment_index === index) || null;

const flash = (message, type = 'success') => {
	notice.value = { message, type };
	window.setTimeout(() => { if (notice.value?.message === message) notice.value = null; }, 3500);
};

const caseScope = createModerationCaseScope();
const caseKey = computed(() => selected.value?.uid ? JSON.stringify([selected.value.uid, currentAccountUid.value, store.getters.getUser?.global_role, selected.value.assigned_to_account_uid, selected.value.status, selected.value.target?.account_uid]) : null);
const captureCase = (requireClaim = true) => {
  const token = canModerate.value && selectedOpen.value ? caseScope.capture(requireClaim) : null;
  return token ? { ...token, uid: selected.value.uid, targetUid: selected.value?.target?.account_uid } : null;
};
const isCurrentCase = token => caseScope.accepts(token);
const clearCaseData = () => {
  evidence.value = null;
  audit.value = [];
  targetRestrictions.value = [];
  aiAssessments.value = [];
  mediaRecords.value = [];
  decision.status = 'resolved';
  decision.resolution_code = 'handled';
  decision.public_explanation = '';
  mediaReason.value = 'Reported attachment requires moderator review.';
  cancelRevoke();
  resetRestrictionDraft();
};
const loseCase = token => {
  if (!isCurrentCase(token)) return;
  selected.value = null;
};
const handleCaseError = (token, error) => {
  if (!isCurrentCase(token)) return false;
  const type = error.response?.data?.detail?.error_type;
  if (error.response?.status === 401 || ['trust_safety_claim_required', 'trust_safety_report_not_found'].includes(type)) {
    loseCase(token);
    flash('Дело больше недоступно для текущего разбора. Обновите очередь.', 'error');
    return false;
  }
  return true;
};
let queueGeneration = 0;
let queueController = null;
let scopeMounted = true;
const queueParams = () => Object.fromEntries(Object.entries(filters).filter(([, value]) => value));
const loadCapabilities = async () => {
	try {
		const response = await ModerationService.restrictionCapabilities();
		restrictionCapabilities.value = response.data.capabilities || [];
		if (!restrictionCapabilities.value.includes(restriction.capability)) restriction.capability = restrictionCapabilities.value[0] || '';
	} catch { restrictionCapabilities.value = []; }
};
const invalidateQueue = () => {
  queueGeneration++;
  queueController?.abort();
  queueController = null;
  reports.value = [];
  total.value = 0;
  selected.value = null;
  queueError.value = '';
};
const loadQueue = async () => {
  if (!scopeMounted || !canModerate.value || !currentAccountUid.value) return;
  const generation = ++queueGeneration;
  queueController?.abort();
  const controller = new AbortController();
  queueController = controller;
  loading.value = true;
  queueError.value = '';
  try {
    const response = await ModerationService.trustSafetyQueue({ ...queueParams(), limit: pageSize, offset: offset.value }, controller.signal);
    if (generation !== queueGeneration) return;
    const items = response.data.reports || [];
    const count = response.data.pagination?.total;
    if (!Array.isArray(items) || !Number.isSafeInteger(count) || count < 0) throw new Error('Invalid queue response');
    // A concurrent decision can empty the last page. Recover to the last
    // valid offset; never show an impossible page range or stale selected case.
    if (!items.length && offset.value > 0) {
      offset.value = Math.max(0, Math.min(offset.value - pageSize, Math.floor(Math.max(0, count - 1) / pageSize) * pageSize));
      selected.value = null;
      await loadQueue();
      return;
    }
    reports.value = items;
    total.value = count;
    if (selected.value) selected.value = reports.value.find((item) => item.uid === selected.value.uid) || null;
  } catch (error) {
    if (generation !== queueGeneration) return;
    reports.value = [];
    total.value = 0;
    selected.value = null;
    queueError.value = [401, 403].includes(error.response?.status) ? 'Нет доступа к очереди платформы.' : 'Не удалось загрузить очередь.';
  } finally {
    if (generation === queueGeneration) { loading.value = false; queueController = null; }
  }
};
const applyQueueFilters = () => { invalidateQueue(); offset.value = 0; return loadQueue(); };
const setArchive = value => {
  if (archive.value === value) return;
  if (archive.value) archiveFilters = { ...filters };
  else activeFilters = { ...filters };
  archive.value = value;
  // Closing a report clears the claim server-side. The archive has no
  // assignee filter and cannot pretend to show previously owned cases.
  Object.assign(filters, value ? archiveFilters : activeFilters);
  return applyQueueFilters();
};
const changePage = direction => {
  const next = offset.value + direction * pageSize;
  if (loading.value || next < 0 || next >= total.value) return;
  invalidateQueue();
  offset.value = next;
  return loadQueue();
};
// Appeal reads and selected appeal mutations have separate generations. The
// server remains authoritative even if a stale browser still shows a role.
const appealScope = createModerationCaseScope();
const appealKey = computed(() => selectedAppeal.value?.uid ? JSON.stringify([
  selectedAppeal.value.uid, currentAccountUid.value, currentRole.value,
  selectedAppeal.value.reviewer_account_uid, selectedAppeal.value.status,
]) : null);
let appealIdentityGeneration = 0;
let appealListGeneration = 0;
let appealController = null;
const clearAppealDraft = () => { appealDecision.decision = 'uphold'; appealDecision.resolution = ''; };
const invalidateAppeals = () => {
  appealIdentityGeneration++;
  appealListGeneration++;
  appealController?.abort();
  appealController = null;
  restrictionAppeals.value = [];
  selectedAppeal.value = null;
  appealScope.invalidate();
  clearAppealDraft();
  appealsError.value = '';
  appealsLoading.value = false;
};
const appealIdentity = () => {
  const generation = appealIdentityGeneration;
  return () => scopeMounted && generation === appealIdentityGeneration && canModerate.value && Boolean(currentAccountUid.value);
};
const loadRestrictionAppeals = async () => {
  const sameIdentity = appealIdentity();
  if (!sameIdentity()) return;
  const generation = ++appealListGeneration;
  appealController?.abort();
  const controller = new AbortController();
  appealController = controller;
  const current = () => sameIdentity() && generation === appealListGeneration;
  appealsLoading.value = true;
  appealsError.value = '';
  try {
    const response = await ModerationService.restrictionAppeals({ status: 'pending', assigned: 'any', limit: 100 }, {
      signal: controller.signal, requestScope: current, noAuthReplay: true,
    });
    if (!current()) return;
    if (!Array.isArray(response.data.appeals)) throw new Error('Invalid appeal response');
    restrictionAppeals.value = response.data.appeals;
    if (selectedAppeal.value) selectedAppeal.value = restrictionAppeals.value.find(item => item.uid === selectedAppeal.value.uid) || null;
  } catch (error) {
    if (!current()) return;
    restrictionAppeals.value = [];
    selectedAppeal.value = null;
    appealsError.value = [401,403].includes(error.response?.status) ? 'Нет доступа к очереди апелляций.' : 'Не удалось загрузить очередь апелляций.';
  } finally {
    if (current()) { appealsLoading.value = false; appealController = null; }
  }
};
const loadAbuseSignals = async () => {
	signalsLoading.value = true;
	try {
		const response = await ModerationService.abuseSignals({ status: 'open', limit: 100 });
		abuseSignals.value = response.data.signals || [];
	} catch (error) {
		if (error.response?.status !== 403) flash('Не удалось загрузить поведенческие сигналы.', 'error');
		abuseSignals.value = [];
	} finally { signalsLoading.value = false; }
};
const reviewSignal = async (signal, decision, calibrationLabel) => {
	busy.value = true;
	try {
		await ModerationService.reviewAbuseSignal(signal.uid, { decision, calibration_label: calibrationLabel });
		await Promise.all([loadAbuseSignals(), loadMetrics()]);
		const messages = {
			true_positive: 'Сигнал подтверждён человеком как реальный abuse.',
			false_positive: 'Сигнал помечен как ложное срабатывание для калибровки.',
			unclear: 'Сигнал отмечен как неясный и не влияет на calibration gate.',
		};
		flash(messages[calibrationLabel] || 'Результат проверки сигнала сохранён.');
	} catch { flash('Не удалось обновить поведенческий сигнал.', 'error'); }
	finally { busy.value = false; }
};
const loadMetrics = async () => {
	metricsLoading.value = true;
	try {
		const response = await ModerationService.trustSafetyMetrics({ window_hours: 168 });
		operationsMetrics.value = response.data.metrics || null;
	} catch (error) {
		if (error.response?.status !== 403) flash('Не удалось загрузить агрегированные Trust & Safety метрики.', 'error');
		operationsMetrics.value = null;
	} finally { metricsLoading.value = false; }
};
const refreshAll = async () => { await Promise.all([loadQueue(), loadRestrictionAppeals(), loadAbuseSignals(), loadMetrics()]); };
const loadMediaRecords = async (token = captureCase()) => {
  if (!isCurrentCase(token) || !evidence.value?.message) return;
  mediaRecords.value = [];
  try {
    const response = await ModerationService.moderationMediaRecords(token.uid);
    if (isCurrentCase(token)) mediaRecords.value = response.data.media_records || [];
  } catch (error) {
    if (handleCaseError(token, error) && error.response?.status !== 403) flash('Не удалось загрузить состояние moderation media.', 'error');
  }
};
const setEvidenceMediaStatus = (index, value) => {
	const file = evidence.value?.message?.media_metadata?.files?.[index];
	if (!file) return;
	if (value) file.moderation_status = value;
	else delete file.moderation_status;
};
const quarantineMedia = async (index) => {
  const token = captureCase();
  if (!token || mediaBusy.value || !evidenceMediaFiles.value[index] || mediaReason.value.trim().length < 3) return;
  mediaBusy.value = true;
	try {
		await ModerationService.quarantineModerationMedia(token.uid, index, { reason: mediaReason.value.trim() });
    if (!isCurrentCase(token)) return;
		setEvidenceMediaStatus(index, 'quarantined');
		await Promise.all([loadMediaRecords(token), loadAudit(token)]);
    if (!isCurrentCase(token)) return;
		flash('Вложение помещено в приватный quarantine storage.');
	} catch (error) {
    if (!handleCaseError(token, error)) return;
		const type = error.response?.data?.detail?.error_type;
		const messages = { moderation_media_not_local_upload: 'Можно карантинить только локальные /uploads вложения.', moderation_media_file_missing: 'Исходный файл уже недоступен.', moderation_authority_insufficient: 'Недостаточно authority для действия над этим Account.' };
		flash(messages[type] || 'Не удалось поместить вложение в карантин.', 'error');
	} finally { mediaBusy.value = false; }
};
const restoreMedia = async (record) => {
  const token = captureCase();
  if (!token || mediaBusy.value || !mediaRecords.value.some(item => item.uid === record.uid)) return;
  mediaBusy.value = true;
	try {
		await ModerationService.restoreModerationMedia(token.uid, record.uid);
    if (!isCurrentCase(token)) return;
		setEvidenceMediaStatus(record.attachment_index, null);
		await Promise.all([loadMediaRecords(token), loadAudit(token)]);
    if (!isCurrentCase(token)) return;
		flash('Вложение восстановлено в публичное хранилище.');
	} catch (error) { if (handleCaseError(token, error)) flash('Не удалось восстановить вложение.', 'error'); }
	finally { mediaBusy.value = false; }
};
const removeMedia = async (record) => {
  const token = captureCase();
  if (!token || mediaBusy.value || !mediaRecords.value.some(item => item.uid === record.uid) || mediaReason.value.trim().length < 3) return;
  mediaBusy.value = true;
	try {
		await ModerationService.removeModerationMedia(token.uid, record.uid, { reason: mediaReason.value.trim() });
    if (!isCurrentCase(token)) return;
		setEvidenceMediaStatus(record.attachment_index, 'removed');
		await Promise.all([loadMediaRecords(token), loadAudit(token)]);
    if (!isCurrentCase(token)) return;
		flash('Вложение удалено из публичной выдачи; evidence copy сохранена по retention policy.');
	} catch (error) { if (handleCaseError(token, error)) flash('Не удалось удалить вложение из публичной выдачи.', 'error'); }
	finally { mediaBusy.value = false; }
};

const loadAIConfig = async () => {
	try {
		const response = await ModerationService.moderationAIConfig();
		Object.assign(aiConfig, response.data.ai || { enabled: false, provider: 'disabled', schema_version: 'v1' });
		aiVisible.value = true;
	} catch (error) {
		aiVisible.value = false;
		if (error.response?.status !== 403) flash('Не удалось получить конфигурацию AI-copilot.', 'error');
	}
};
const loadAIAssessments = async (token = captureCase()) => {
  if (!isCurrentCase(token) || !aiVisible.value) return;
  aiAssessments.value = [];
  try {
    const response = await ModerationService.moderationAIAssessments(token.uid, { limit: 10 });
    if (isCurrentCase(token)) aiAssessments.value = response.data.assessments || [];
  } catch (error) {
    if (handleCaseError(token, error) && error.response?.status !== 403) flash('Не удалось загрузить историю AI-рекомендаций.', 'error');
  }
};
const requestAIAssessment = async () => {
  const token = captureCase();
  if (!token || aiBusy.value) return;
  aiBusy.value = true;
	try {
		await ModerationService.createModerationAIAssessment(token.uid);
    if (!isCurrentCase(token)) return;
		await Promise.all([loadAIAssessments(token), loadAudit(token)]);
    if (!isCurrentCase(token)) return;
		flash('AI-рекомендация готова. Решение остаётся за модератором.');
	} catch (error) {
    if (!handleCaseError(token, error)) return;
		const type = error.response?.data?.detail?.error_type;
		const messages = {
			moderation_ai_not_configured: 'AI-провайдер не настроен.',
			moderation_ai_provider_unavailable: 'AI-провайдер временно недоступен.',
			moderation_ai_assessment_limit_reached: 'Для этой жалобы исчерпан лимит AI-анализов.',
			trust_safety_claim_required: 'Сначала возьмите жалобу в работу.',
		};
		flash(messages[type] || 'Не удалось выполнить AI-анализ.', 'error');
	} finally { aiBusy.value = false; }
};
const recordAIOutcome = async (item, outcome) => {
  const token = captureCase();
  if (!token || aiBusy.value || !aiAssessments.value.some(assessment => assessment.uid === item.uid)) return;
  aiBusy.value = true;
	try {
		await ModerationService.setModerationAIOutcome(token.uid, item.uid, { outcome });
    if (!isCurrentCase(token)) return;
		await Promise.all([loadAIAssessments(token), loadAudit(token)]);
    if (!isCurrentCase(token)) return;
		flash(outcome === 'rejected' ? 'AI-рекомендация отклонена.' : 'Результат AI-рекомендации сохранён.');
	} catch (error) { if (handleCaseError(token, error)) flash('Не удалось сохранить результат AI-рекомендации.', 'error'); }
	finally { aiBusy.value = false; }
};
const useAISuggestion = async (item, outcome) => {
  const token = captureCase();
  if (!token || aiBusy.value || !aiAssessments.value.some(assessment => assessment.uid === item.uid)) return;
	if (!item.suggested_capability || !item.suggested_duration_minutes) return;
	if (!restrictionCapabilities.value.includes(item.suggested_capability)) {
		flash('Предложенную AI возможность нельзя применить с вашими текущими полномочиями.', 'error');
		return;
	}
	restriction.capability = item.suggested_capability;
	restriction.scope_type = item.suggested_scope_type === 'space' && selected.value?.source_space_uid ? 'space' : 'platform';
	restriction.duration = String(item.suggested_duration_minutes);
	restriction.reason_code = selected.value?.category ? `${selected.value.category}_abuse` : 'policy_violation';
	restriction.public_explanation = item.summary;
	await recordAIOutcome(item, outcome);
  if (!isCurrentCase(token)) return;
	flash(outcome === 'accepted' ? 'AI-предложение перенесено в черновик санкции. Проверьте его перед применением.' : 'AI-предложение взято за основу. Отредактируйте черновик перед применением.');
};
const resetRestrictionDraft = () => {
	restriction.capability = restrictionCapabilities.value[0] || '';
	restriction.scope_type = 'platform';
	restriction.duration = '1440';
	restriction.reason_code = selected.value?.category ? `${selected.value.category}_abuse` : '';
	restriction.public_explanation = '';
};
const loadTargetRestrictions = async (token = captureCase()) => {
  if (!isCurrentCase(token) || !token.targetUid) return;
  targetRestrictions.value = [];
  try {
    const response = await ModerationService.targetRestrictions(token.targetUid, { include_inactive: true, limit: 50 });
    if (isCurrentCase(token)) targetRestrictions.value = response.data.restrictions || [];
  } catch (error) { if (handleCaseError(token, error)) targetRestrictions.value = []; }
};
const selectReport = report => {
  selected.value = report;
  const token = captureCase();
  if (token) {
    loadAudit(token);
    loadTargetRestrictions(token);
    loadAIAssessments(token);
  }
};
const replaceSelected = (report, token) => {
  if (!isCurrentCase(token) || report.uid !== token.uid) return false;
  selected.value = report;
  const index = reports.value.findIndex(item => item.uid === report.uid);
  if (index >= 0) reports.value[index] = report;
  return true;
};

const selectAppeal = appeal => {
  if (!canModerate.value || appealsLoading.value || !restrictionAppeals.value.includes(appeal)) return;
  selectedAppeal.value = appeal;
};
const captureAppeal = (requireClaim) => {
  if (!canModerate.value || appealsLoading.value || appealBusy.value || selectedAppeal.value?.status !== 'pending') return null;
  const token = appealScope.capture(requireClaim);
  return token ? { ...token, uid: selectedAppeal.value.uid } : null;
};
const reviewAppeal = async (operation, requireClaim, success, failure, payload = null) => {
  const token = captureAppeal(requireClaim);
  if (!token || (!requireClaim && selectedAppeal.value.reviewer_account_uid)) return;
  const sameIdentity = appealIdentity();
  const current = () => sameIdentity() && appealScope.accepts(token);
  appealBusy.value = true;
  // Only cancel/guard admission before dispatch. Once sent, the mutation may
  // have committed. Never replay it on auth/CSRF failure or infer rollback.
  const options = { requestScope: current, noAuthReplay: true };
  try {
    if (payload) await operation(token.uid, payload, options);
    else await operation(token.uid, options);
    if (current()) {
      if (payload) selectedAppeal.value = null;
      flash(success);
    }
  } catch (error) {
    if (current()) {
      const type = error.response?.data?.detail?.error_type;
      if ([401,403,404].includes(error.response?.status)) selectedAppeal.value = null;
      flash(failure[type] || failure.default, 'error');
    }
  } finally {
    // Reconcile against a fresh server read, not the delayed mutation payload.
    // A changed identity already owns its own list generation.
    if (sameIdentity()) await Promise.all([loadRestrictionAppeals(), ...(payload ? [loadTargetRestrictions()] : [])]);
    appealBusy.value = false;
  }
};
const claimRestrictionAppeal = () => reviewAppeal(
  ModerationService.claimRestrictionAppeal, false, 'Апелляция закреплена за вами для независимого пересмотра.', {
    independent_appeal_reviewer_required: 'Эту апелляцию должен проверить другой доступный модератор.',
    appeal_reviewer_authority_insufficient: 'Ваш уровень полномочий ниже уровня, требуемого для пересмотра этой санкции.',
    platform_restriction_appeal_already_claimed: 'Апелляцию уже взял другой модератор.',
    default: 'Результат назначения не подтверждён. Проверьте очередь перед повтором.',
  });
const releaseRestrictionAppeal = () => reviewAppeal(
  ModerationService.releaseRestrictionAppeal, true, 'Апелляция возвращена в общую очередь.', {
    default: 'Результат освобождения не подтверждён. Проверьте очередь перед повтором.',
  });
const resolveRestrictionAppeal = () => {
  const payload = { ...appealDecision };
  if (payload.resolution.trim().length < 3) return;
  return reviewAppeal(ModerationService.resolveRestrictionAppeal, true,
    payload.decision === 'overturn' ? 'Апелляция удовлетворена, активное ограничение снято.' : 'Апелляция рассмотрена, ограничение оставлено.', {
      platform_restriction_appeal_claim_required: 'Сначала возьмите апелляцию в работу.',
      default: 'Результат пересмотра не подтверждён. Проверьте очередь перед повтором.',
    }, payload);
};

const claim = async () => {
  const token = captureCase(false);
  if (!token || busy.value || selected.value.assigned_to_account_uid) return;
  busy.value = true;
  try {
    const response = await ModerationService.claimTrustSafetyReport(token.uid);
    if (!replaceSelected(response.data.report, token)) { await loadQueue(); return; }
    const claimed = captureCase();
    if (claimed) await Promise.all([loadAudit(claimed), loadTargetRestrictions(claimed), loadAIAssessments(claimed)]);
    if (isCurrentCase(claimed)) flash('Жалоба закреплена за вами.');
    await loadQueue();
  } catch (error) {
    if (handleCaseError(token, error)) flash(error.response?.data?.detail?.error_type === 'trust_safety_report_already_claimed' ? 'Жалобу уже взял другой модератор.' : 'Не удалось взять жалобу.', 'error');
    await loadQueue();
  } finally { busy.value = false; }
};
const release = async () => {
  const token = captureCase();
  if (!token || busy.value) return;
  busy.value = true;
  // Hide data immediately, without cancelling a write that may already reach the server.
  releasingUid.value = token.uid;
  const releaseToken = captureCase(false);
  try {
    const response = await ModerationService.releaseTrustSafetyReport(token.uid);
    if (replaceSelected(response.data.report, releaseToken)) flash('Жалоба возвращена в общую очередь.');
    await loadQueue();
  } catch (error) {
    if (handleCaseError(releaseToken, error)) { loseCase(releaseToken); flash('Не удалось освободить жалобу.', 'error'); }
    await loadQueue();
  } finally { releasingUid.value = null; busy.value = false; }
};
const loadEvidence = async () => {
  const token = captureCase();
  if (!token || busy.value) return;
  busy.value = true;
  try {
    const response = await ModerationService.trustSafetyEvidence(token.uid);
    if (!isCurrentCase(token)) return;
    evidence.value = response.data.evidence;
    await Promise.all([loadAudit(token), loadMediaRecords(token)]);
  } catch (error) {
    if (isCurrentCase(token) && [401,403,404].includes(error.response?.status)) {
      loseCase(token);
      flash('Evidence доступен только владельцу claim.', 'error');
      await loadQueue();
    } else if (handleCaseError(token, error)) flash('Не удалось загрузить evidence.', 'error');
  } finally { busy.value = false; }
};
const loadAudit = async (token = captureCase()) => {
  if (!isCurrentCase(token)) return;
  try {
    const response = await ModerationService.trustSafetyAudit(token.uid);
    if (isCurrentCase(token)) audit.value = response.data.events || [];
  } catch (error) { if (handleCaseError(token, error)) audit.value = []; }
};
const createRestriction = async () => {
	const token = captureCase();
  if (!token || !token.targetUid || busy.value) return;
	busy.value = true;
	try {
		const payload = {
			target_account_uid: token.targetUid,
			capability: restriction.capability,
			scope_type: restriction.scope_type,
			scope_uid: restriction.scope_type === 'space' ? selected.value.source_space_uid : null,
			reason_code: restriction.reason_code,
			public_explanation: restriction.public_explanation,
			duration_minutes: restriction.duration === 'permanent' ? null : Number(restriction.duration),
			report_uid: token.uid,
		};
		await ModerationService.createRestriction(payload);
    if (!isCurrentCase(token)) return;
		resetRestrictionDraft();
		await Promise.all([loadTargetRestrictions(token), loadAudit(token)]);
    if (!isCurrentCase(token)) return;
		flash('Ограничение применено. Жалоба остаётся открытой до явного решения.');
	} catch (error) {
    if (!handleCaseError(token, error)) return;
		const type = error.response?.data?.detail?.error_type;
		const messages = {
			moderation_authority_insufficient: 'Нельзя ограничить Account с равным или более высоким уровнем полномочий.',
			permanent_restriction_permission_required: 'Для бессрочного ограничения нужны повышенные права.',
			account_access_permission_required: 'Для полного ограничения Account нужны повышенные права.',
			trust_safety_claim_required: 'Сначала возьмите жалобу в работу.',
			moderation_capability_not_enforced_yet: 'Эта санкция ещё не имеет полного server-side enforcement.',
		};
		flash(messages[type] || 'Не удалось применить ограничение.', 'error');
	} finally { busy.value = false; }
};
const startRevoke = (uid) => { revokeUid.value = uid; revokeReason.value = ''; };
const cancelRevoke = () => { revokeUid.value = null; revokeReason.value = ''; };
const revokeRestriction = async () => {
	const token = captureCase();
  const uid = revokeUid.value;
  if (!token || busy.value || !uid || !targetRestrictions.value.some(item => item.uid === uid)) return;
	busy.value = true;
	try {
		await ModerationService.revokeRestriction(uid, revokeReason.value);
    if (!isCurrentCase(token)) return;
		cancelRevoke();
		await loadTargetRestrictions(token);
    if (!isCurrentCase(token)) return;
		flash('Ограничение снято; история решения сохранена.');
	} catch (error) {
    if (!handleCaseError(token, error)) return;
		const type = error.response?.data?.detail?.error_type;
		flash(type === 'moderation_authority_insufficient' ? 'Недостаточный уровень полномочий для снятия этой санкции.' : 'Не удалось снять ограничение.', 'error');
	} finally { busy.value = false; }
};
const decide = async () => {
  const token = captureCase();
  if (!token || busy.value) return;
  busy.value = true;
  const payload = { ...decision };
  try {
    const response = await ModerationService.decideTrustSafetyReport(token.uid, payload);
    if (replaceSelected(response.data.report, token)) flash(payload.status === 'escalated' ? 'Жалоба эскалирована.' : 'Решение сохранено.');
    await loadQueue();
  } catch (error) {
    if (handleCaseError(token, error)) flash('Не удалось сохранить решение.', 'error');
  } finally { busy.value = false; }
};
watch([caseKey, ownsSelected], ([key, claimed]) => {
  if (caseScope.select(key, claimed)) clearCaseData();
}, { flush: 'sync' });
watch([appealKey, ownsSelectedAppeal], ([key, claimed]) => {
  if (appealScope.select(key, claimed)) clearAppealDraft();
}, { flush: 'sync' });
watch([currentAccountUid, currentRole], () => {
  invalidateAppeals();
  if (scopeMounted && canModerate.value && currentAccountUid.value) loadRestrictionAppeals();
  else appealsError.value = 'Нет доступа к очереди апелляций.';
  invalidateQueue();
  offset.value = 0;
  if (scopeMounted && canModerate.value && currentAccountUid.value) loadQueue();
  else { loading.value = false; queueError.value = 'Нет доступа к очереди платформы.'; }
}, { flush: 'sync' });
onBeforeUnmount(() => { scopeMounted = false; invalidateAppeals(); invalidateQueue(); caseScope.select(null, false); });

watch(() => decision.status, (value) => { if (value === 'escalated') decision.resolution_code = 'needs_platform_action'; else if (decision.resolution_code === 'needs_platform_action') decision.resolution_code = value === 'dismissed' ? 'no_violation' : 'handled'; });
watch(() => selected.value?.source_space_uid, (value) => { if (!value && restriction.scope_type === 'space') restriction.scope_type = 'platform'; });

const automationModeLabel = (value) => ({ off: 'выключен', shadow: 'shadow — без санкций', enforce: 'enforce' }[value] || value || 'выключен');
const calibrationSummaryLabel = (calibration) => {
	if (!calibration) return 'нет данных';
	const dm = calibration.signal_types?.dm_distinct_recipient_burst;
	const invites = calibration.signal_types?.space_invite_recipient_burst;
	const dmLabel = dm ? `DM: ${dm.would_hold_labeled_count} labels / FP ${dm.false_positive_percent}%` : 'DM: нет данных';
	const inviteLabel = invites ? `invites: ${invites.would_hold_labeled_count} labels / FP ${invites.false_positive_percent}%` : 'invites: нет данных';
	return `${dmLabel} · ${inviteLabel} · approval ${calibration.enforcement_approved ? 'да' : 'нет'}`;
};
const storageLifecycleLabel = (value) => {
	if (!value?.declared) return 'production backup/snapshot сроки ещё не объявлены';
	return `backup ${value.backup_retention_days} дн. · snapshot ${value.snapshot_retention_days} дн.`;
};
const abuseSignalLabel = (value) => ({ message_rate_limit: 'Повторное превышение лимита сообщений', dm_distinct_recipient_burst: 'Массовые личные контакты', space_invite_recipient_burst: 'Массовые приглашения' }[value] || value);
const abuseSeverityLabel = (value) => ({ low: 'низкий риск', medium: 'средний риск', high: 'высокий риск', critical: 'критический риск' }[value] || value);
const abuseSurfaceLabel = (value) => ({ messenger: 'Messenger', space: 'Space chat', space_invitation: 'Приглашения в Space' }[value] || value);
const abuseWindowLabel = (seconds) => seconds % 60 === 0 ? `${Math.round(seconds / 60)} мин.` : `${seconds} сек.`;
const priorityLabel = (value) => ({ high: 'Высокий', normal: 'Обычный', low: 'Низкий' }[value] || value);
const statusLabel = (value) => ({ triage: 'Новая', in_review: 'В работе', escalated: 'Эскалация', resolved: 'Решено', dismissed: 'Закрыто' }[value] || value);
const sourceLabel = (value) => ({ persona: 'Профиль', messenger_message: 'Личное сообщение', space_message: 'Сообщение пространства' }[value] || value);
const categoryLabels = { spam: 'Спам', harassment: 'Преследование', sexual: 'Сексуальный контент', violence: 'Угрозы / насилие', privacy: 'Приватность', impersonation: 'Выдача себя за другого', fraud: 'Мошенничество', hate: 'Ненависть / травля группы', self_harm: 'Риск самоповреждения', minor_safety: 'Безопасность несовершеннолетних', other: 'Другое' };
const categoryLabel = value => categoryLabels[value] || value;
const assignmentLabel = report => !report.assigned_to_account_uid ? 'Свободна' : report.assigned_to_account_uid === currentAccountUid.value ? 'Моя' : 'Другой модератор';
const queueAgeLabel = value => {
  const date = new Date(value && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value + 'Z' : value);
  return value && Number.isFinite(date.getTime()) ? durationLabel((Date.now() - date.getTime()) / 1000) : '—';
};
const capabilityLabel = (value) => ({ 'messenger.send': 'Отправка личных сообщений', 'space.chat.send': 'Сообщения в пространствах', 'media.upload': 'Загрузка медиа' }[value] || value);
const aiSeverityLabel = (value) => ({ low: 'Низкий риск', medium: 'Средний риск', high: 'Высокий риск', critical: 'Критический риск' }[value] || value);
const aiActionLabel = (value) => ({ none: 'без санкции', temporary_restriction: 'временное ограничение' }[value] || value);
const aiOutcomeLabel = (value) => ({ not_used: 'ещё не оценено', accepted: 'принято как черновик', modified: 'взято за основу и изменяется', rejected: 'отклонено' }[value] || value);
const aiDurationLabel = (value) => ({ 60: '1 час', 1440: '24 часа', 10080: '7 дней', 43200: '30 дней' }[value] || (value ? `${value} мин.` : '—'));
const restrictionStatusLabel = (value) => ({ active: 'активно', expired: 'завершено', revoked: 'снято' }[value] || value);
const restrictionScopeLabel = (item) => item.scope_type === 'space' ? 'конкретное пространство' : 'вся платформа';
const mediaStatusLabel = (value) => ({ quarantined: 'в карантине', restored: 'восстановлено', removed: 'удалено из публичной выдачи' }[value] || 'активно');
const auditLabel = (value) => ({ report_created: 'Жалоба создана', duplicate_submission: 'Повторная отправка', report_claimed: 'Взято в работу', report_released: 'Возвращено в очередь', evidence_viewed: 'Evidence просмотрен', restriction_issued: 'Применено ограничение', restriction_appeal_created: 'Создана апелляция', restriction_appeal_resolved: 'Апелляция рассмотрена', media_quarantined: 'Вложение помещено в карантин', media_restored: 'Вложение восстановлено', media_removed: 'Вложение удалено из публичной выдачи', media_evidence_expired: 'Private evidence очищено по retention policy', report_decided: 'Решение сохранено' }[value] || value);
const formatDate = (value) => value ? new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value)) : '';
const durationLabel = (seconds) => {
	const value = Math.max(0, Number(seconds) || 0);
	if (value < 60) return `${Math.round(value)} сек.`;
	if (value < 3600) return `${Math.round(value / 60)} мин.`;
	if (value < 86400) return `${(value / 3600).toFixed(1)} ч.`;
	return `${(value / 86400).toFixed(1)} дн.`;
};

onMounted(async () => { await Promise.all([loadQueue(), loadCapabilities(), loadRestrictionAppeals(), loadAbuseSignals(), loadMetrics(), loadAIConfig()]); resetRestrictionDraft(); });
</script>

<style scoped>
.ts-shell{display:grid;gap:var(--ui-space-5);padding-bottom:var(--ui-space-8)}.ts-hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(15rem,22rem);gap:var(--ui-space-5);padding:clamp(1.25rem,4vw,2.3rem);border:1px solid var(--ui-border);border-radius:var(--ui-radius-xl);background:linear-gradient(135deg,var(--ui-surface),var(--ui-primary-soft))}.eyebrow{color:var(--ui-primary);font-size:var(--ui-text-xs);font-weight:800;letter-spacing:.08em;text-transform:uppercase}.ts-hero h1,.review-head h2,.section-head h2{margin:.3rem 0 0}.ts-hero p,.review-head p{color:var(--ui-text-muted);line-height:1.55}.hero-note{align-self:center;display:flex;gap:.7rem;padding:1rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-lg);background:var(--ui-surface);color:var(--ui-text-muted);line-height:1.45}.hero-note i{color:var(--ui-primary)}.filters{display:flex;gap:.75rem;align-items:end;flex-wrap:wrap}.filters label,.decision label,.restriction-form label,.revoke-form label,.appeal-decision label{display:grid;gap:.35rem;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}select,textarea,input{border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface);color:var(--ui-text);padding:.65rem .75rem}.workspace{display:grid;grid-template-columns:minmax(17rem,25rem) minmax(0,1fr);gap:var(--ui-space-4);align-items:start}.queue-panel,.review-panel{display:grid;gap:.65rem}.review-panel{min-height:24rem;padding:var(--ui-space-4);border:1px solid var(--ui-border);border-radius:var(--ui-radius-xl);background:var(--ui-surface)}.report-card{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:.7rem;width:100%;padding:.8rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-lg);background:var(--ui-surface);color:var(--ui-text);text-align:left;cursor:pointer}.report-card.active{border-color:var(--ui-primary);box-shadow:0 0 0 2px var(--ui-primary-soft)}.report-copy{min-width:0;display:grid;gap:.15rem}.report-copy span,.report-copy small{color:var(--ui-text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.priority{padding:.2rem .45rem;border-radius:var(--ui-radius-pill);font-size:.65rem;font-weight:800}.priority--high{background:var(--ui-danger-soft);color:var(--ui-danger)}.priority--normal{background:var(--ui-primary-soft);color:var(--ui-primary)}.priority--low{background:var(--ui-surface-muted);color:var(--ui-text-muted)}.review-head{display:flex;justify-content:space-between;gap:1rem}.review-head>div{min-width:0}.status-pill{align-self:start;padding:.3rem .6rem;border-radius:var(--ui-radius-pill);background:var(--ui-surface-muted);font-size:var(--ui-text-xs);font-weight:800}.review-actions{display:flex;gap:.5rem;flex-wrap:wrap}.evidence,.decision,.audit,.restriction-panel,.appeal-review,.ai-panel{display:grid;gap:.75rem;padding:1rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-lg);background:var(--ui-surface-muted)}.evidence header,.section-head{display:flex;justify-content:space-between;gap:1rem}.section-head h3{margin:.2rem 0 0}.section-head>span{max-width:18rem;color:var(--ui-text-muted);font-size:var(--ui-text-xs);text-align:right}.appeal-workspace{display:grid;grid-template-columns:minmax(15rem,22rem) minmax(0,1fr);gap:.75rem}.appeal-list,.appeal-detail{display:grid;gap:.5rem;align-content:start}.appeal-detail{min-height:9rem;padding:.75rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface)}.appeal-card{display:grid;gap:.2rem;padding:.7rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface);color:var(--ui-text);text-align:left;cursor:pointer}.appeal-card.active{border-color:var(--ui-primary)}.appeal-card span,.appeal-detail small,.appeal-detail-head span{color:var(--ui-text-muted);font-size:var(--ui-text-xs)}.appeal-detail-head{display:flex;justify-content:space-between;gap:.75rem}.appeal-detail-head>div{display:grid;gap:.2rem}.appeal-body{margin:.25rem 0;color:var(--ui-text);line-height:1.5;white-space:pre-wrap}.appeal-decision{display:grid;gap:.6rem;margin-top:.5rem}.message-evidence{padding:.8rem;border-radius:var(--ui-radius-md);background:var(--ui-surface)}.message-evidence p{white-space:pre-wrap;overflow-wrap:anywhere}.media-review{display:grid;gap:.6rem;padding:.75rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface)}.media-review__head,.media-review__item{display:flex;justify-content:space-between;gap:.75rem;align-items:center}.media-review__head span,.media-review__item span{color:var(--ui-text-muted);font-size:var(--ui-text-xs)}.media-review__item>div:first-child{display:grid;gap:.15rem}.media-review label{display:grid;gap:.35rem;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}.decision-grid,.restriction-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.75rem}.restriction-form{display:grid;gap:.75rem}.action-note{display:flex;align-items:center;justify-content:space-between;gap:1rem}.action-note span{color:var(--ui-text-muted);font-size:var(--ui-text-xs);line-height:1.45}.restriction-history{display:grid;gap:.55rem;padding-top:.25rem}.restriction-history h4{margin:.25rem 0}.restriction-row{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.75rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface)}.restriction-row>div{display:grid;gap:.15rem}.restriction-row span,.restriction-row small{color:var(--ui-text-muted)}.revoke-form{display:grid;gap:.65rem;padding:.75rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface)}.revoke-form>div{display:flex;justify-content:flex-end;gap:.5rem}.audit-row{display:flex;justify-content:space-between;gap:1rem;padding:.45rem 0;border-bottom:1px solid var(--ui-border)}.state{display:grid;place-items:center;align-content:center;gap:.4rem;min-height:10rem;padding:1rem;color:var(--ui-text-muted);text-align:center}.state--review{min-height:20rem}.state--compact{min-height:7rem}.notice{padding:.75rem 1rem;border-radius:var(--ui-radius-md);background:var(--ui-success-soft);color:var(--ui-success)}.notice--error{background:var(--ui-danger-soft);color:var(--ui-danger)}.metric-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:.65rem}.metric-card{display:grid;gap:.2rem;padding:.8rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface)}.metric-card strong{font-size:var(--ui-text-xl)}.metric-card span{font-weight:700}.metric-card small{color:var(--ui-text-muted)}
@media(max-width:860px){.ts-hero,.workspace,.appeal-workspace{grid-template-columns:1fr}.metric-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.queue-panel{max-height:20rem;overflow:auto}.decision-grid,.restriction-grid{grid-template-columns:1fr}.section-head,.action-note{display:grid}.section-head>span{text-align:left;max-width:none}}@media(max-width:560px){.metric-grid{grid-template-columns:1fr}.filters>*{width:100%}.review-head,.appeal-detail-head{display:grid}.review-actions{display:grid}.review-actions .ui-button{width:100%}.restriction-row{align-items:stretch;display:grid}.revoke-form>div{display:grid}.action-note .ui-button{width:100%}}
.ts-hero{padding:clamp(.9rem,2vw,1.3rem);gap:1rem}.ts-hero p{margin:.4rem 0}.hero-note{padding:.75rem}.queue-navigation{display:grid;gap:.75rem;min-width:0}.queue-switch,.queue-pagination{display:flex;gap:.5rem;flex-wrap:wrap}.queue-switch button[aria-pressed="true"]{border-color:var(--ui-primary);background:var(--ui-primary);color:var(--ui-primary-contrast)}.queue-switch button[aria-pressed="false"]{border-color:var(--ui-border);background:var(--ui-surface);color:var(--ui-text)}.queue-switch button:focus-visible{outline:2px solid var(--ui-primary);outline-offset:2px}.queue-count{margin:.25rem 0;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}.queue-panel,.review-panel{min-width:0}.queue-pagination{justify-content:space-between}.archive-summary p{white-space:pre-wrap;overflow-wrap:anywhere}.review-head p{overflow-wrap:anywhere}
@media(max-width:560px){.ts-shell{gap:1rem}.ts-hero{gap:.65rem}.ts-hero h1{font-size:clamp(1.25rem,5vw,1.5rem);line-height:1.2}.ts-hero p,.hero-note{font-size:var(--ui-text-sm);line-height:1.4}.hero-note{padding:.6rem}.queue-switch>*{flex:1;min-width:0}.queue-navigation .filters{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.5rem}.queue-navigation .filters>*{min-width:0;width:100%}.queue-navigation .filters select{min-width:0;max-width:100%;width:100%}.queue-navigation .filters>button{grid-column:1/-1}}
</style>