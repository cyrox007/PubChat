<template>
	<main class="device-settings container">
		<header class="device-settings__header">
			<RouterLink class="device-back" :to="{ name: 'Profile' }">‹ Профиль</RouterLink>
			<div class="device-heading">
				<div>
					<span class="device-settings__eyebrow">Безопасность аккаунта</span>
					<h1>Устройства и сеансы</h1>
				</div>
				<button class="ui-button ui-button--secondary" type="button" :disabled="loading || !!working || terminal" @click="loadSessions">
					<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false"><path d="M20 7v5h-5M4 17v-5h5M5.8 7a8 8 0 0 1 13.9 3M18.2 17a8 8 0 0 1-13.9-3" stroke-linecap="round" stroke-linejoin="round"/></svg>
					{{ loading && devices.length ? 'Обновляем…' : 'Обновить' }}
				</button>
			</div>
			<p>Активные авторизации этого аккаунта. Завершение сеанса не удаляет E2EE-ключ устройства.</p>
		</header>

		<div v-if="error" class="device-notice device-notice--danger" role="alert">
			<span> {{ error }}</span>
			<button v-if="!terminal && !loading && !working" class="ui-button ui-button--secondary" type="button" @click="loadSessions">Повторить</button>
		</div>
		<p v-if="notice" class="device-notice device-notice--success" role="status">{{ notice }}</p>

		<div v-if="loading && !devices.length" class="device-loading ui-surface" role="status" aria-label="Загружаем активные сеансы">
			<span class="device-skeleton"></span><span class="device-skeleton"></span><span class="device-skeleton"></span>
			<span>Загружаем активные сеансы…</span>
		</div>
		<template v-else-if="!terminal && devices.length">
			<section class="device-summary ui-surface" aria-label="Активные авторизации">
				<div><strong>{{ devices.length }}</strong><span>Устройства</span></div>
				<div><strong>{{ sessionCount }}</strong><span>Сеансы</span></div>
				<span v-if="loading" class="device-refresh" role="status">Обновляем…</span>
			</section>
			<p v-if="stale" class="device-stale">Показан последний загруженный список. Для действий обновите его.</p>
			<div class="device-list" :aria-busy="loading || !!working">
				<article v-for="device in orderedDevices" :key="device.device_uid" class="device-card ui-surface" :class="{ 'device-card--current': device.current }">
					<header>
						<span class="device-card__icon" aria-hidden="true">
							<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" focusable="false">
								<template v-if="isMobile(device.user_agent)"><rect x="6" y="2.5" width="12" height="19" rx="2"/><path d="M10 18h4"/></template>
								<template v-else><rect x="3" y="4" width="18" height="13" rx="1.5"/><path d="M2 20h20"/></template>
							</svg>
						</span>
						<div class="device-card__title">
							<div><strong>{{ device.device_label || 'Неизвестное устройство' }}</strong><span v-if="device.current" class="current-badge">Это устройство</span></div>
							<small>{{ browserLabel(device.user_agent) }}</small>
						</div>
						<button v-if="!device.current" class="text-action danger" type="button" :disabled="actionsDisabled" @click="revokeDevice(device)">Завершить все сеансы</button>
					</header>
					<div class="session-list">
						<div v-for="session in orderedSessions(device)" :key="session.uid" class="session-row">
							<div>
								<strong>{{ session.current ? 'Текущий сеанс' : 'Сеанс' }}</strong>
								<small>Последняя активность: {{ formatDate(session.last_seen_at) }}</small>
								<small v-if="session.ip_address">IP: {{ session.ip_address }}</small>
							</div>
							<button class="text-action" :class="{ danger: !session.current }" type="button" :disabled="actionsDisabled" @click="revokeSession(session)">
								{{ working === session.uid ? 'Завершаем…' : session.current ? 'Выйти здесь' : 'Завершить' }}
							</button>
						</div>
					</div>
				</article>
			</div>
			<section class="device-bulk ui-surface">
				<div><strong>Остальные сеансы</strong><p>Текущий сеанс останется активен.</p></div>
				<button class="text-action danger" type="button" :disabled="actionsDisabled || sessionCount <= 1" @click="revokeOthers">
					{{ working === 'others' ? 'Завершаем…' : 'Завершить остальные сеансы' }}
				</button>
			</section>
		</template>
		<div v-else-if="!loading && !error" class="device-empty ui-surface">
			<strong>Активные сеансы не найдены</strong>
			<button class="ui-button ui-button--secondary" type="button" @click="loadSessions">Обновить</button>
		</div>
		<footer class="device-footnote">
			<span>Одновременно можно входить с телефона, компьютера и разных вкладок. Криптографические устройства управляются отдельно.</span>
		</footer>
	</main>
</template>

<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { useStore } from 'vuex';
import AuthService from '@/API/AuthService';

const router = useRouter();
const store = useStore();
const devices = ref([]);
const loading = ref(true);
const working = ref('');
const error = ref('');
const notice = ref('');
const stale = ref(false);
const terminal = ref(false);
const accountUid = computed(() => store.getters.isAuth ? store.getters.getAccount?.uid : null);
const sessionCount = computed(() => devices.value.reduce((sum, device) => sum + (device.sessions?.length || 0), 0));
const orderedDevices = computed(() => [...devices.value].sort((a,b) => Number(b.current) - Number(a.current)));
const orderedSessions = device => [...(device.sessions || [])].sort((a,b) => Number(b.current) - Number(a.current));
const actionsDisabled = computed(() => loading.value || !!working.value || stale.value || terminal.value);
let generation = 0;

const formatDate = value => {
	if (!value) return 'неизвестно';
	// The identity service serializes naive UTC timestamps; present them in local time.
	const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + 'Z';
	const date = new Date(normalized);
	return Number.isNaN(date.getTime()) ? 'неизвестно' : new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};
const browserLabel = ua => {
	const value = String(ua || '');
	if (/Edg(?:A|iOS)?\//.test(value)) return 'Microsoft Edge';
	if (/Chrome\/|CriOS\//.test(value)) return 'Chrome';
	if (/Firefox\/|FxiOS\//.test(value)) return 'Firefox';
	if (/Safari\//.test(value)) return 'Safari';
	return 'Браузер / приложение PubChat';
};
const isMobile = ua => /Android|iPhone|iPad|Mobile/i.test(String(ua || ''));

const fail = (failure, fallback) => {
	const status = failure.response?.status;
	terminal.value = status === 401 || status === 403;
	if (terminal.value) {
		devices.value = [];
		notice.value = '';
		stale.value = false;
		error.value = status === 401 ? 'Сеанс завершён. Войдите снова.' : 'Нет доступа к списку сеансов.';
	} else {
		error.value = fallback;
		stale.value = true;
	}
};

const loadSessions = async () => {
	const version = ++generation, uid = accountUid.value;
	const current = () => version === generation && uid === accountUid.value;
	loading.value = true;
	error.value = '';
	terminal.value = false;
	try {
		const response = await AuthService.sessions();
		if (!current()) return;
		devices.value = response.data?.devices || [];
		stale.value = false;
	} catch (loadError) {
		if (current()) fail(loadError, 'Не удалось получить список активных устройств.');
	} finally {
		if (current()) loading.value = false;
	}
};

const finishCurrentSession = async () => {
	await store.dispatch('clearUser');
	await router.replace({ name: 'login', query: { reason: 'session' } });
};

const perform = async (key, confirmation, action, success, failure) => {
	if (actionsDisabled.value || !window.confirm(confirmation)) return;
	const version = generation, uid = accountUid.value;
	const current = () => version === generation && uid === accountUid.value;
	working.value = key;
	error.value = '';
	notice.value = '';
	try {
		const response = await action();
		if (!current()) return;
		if (response.data?.current_revoked) return finishCurrentSession();
		notice.value = success;
		await loadSessions();
	} catch (actionError) {
		if (current()) fail(actionError, failure);
	} finally {
		if (uid === accountUid.value && working.value === key) working.value = '';
	}
};
const revokeSession = session => perform(session.uid,
	session.current ? 'Выйти из текущего сеанса?' : 'Завершить этот сеанс?',
	() => AuthService.revokeSession(session.uid), 'Сеанс завершён.', 'Не удалось завершить сеанс. Обновите список перед повтором.');
const revokeDevice = device => perform(device.device_uid,
	'Завершить все сеансы этого устройства?', () => AuthService.revokeDevice(device.device_uid),
	'Сеансы устройства завершены.', 'Не удалось завершить сеансы устройства. Обновите список перед повтором.');
const revokeOthers = () => perform('others', 'Завершить все сеансы, кроме текущего?',
	() => AuthService.revokeOtherSessions(), 'Остальные сеансы завершены.', 'Не удалось завершить остальные сеансы. Обновите список перед повтором.');

watch(accountUid, uid => {
	++generation;
	devices.value = [];
	working.value = '';
	error.value = '';
	notice.value = '';
	stale.value = false;
	terminal.value = false;
	loading.value = Boolean(uid);
	if (uid) loadSessions();
});
onMounted(loadSessions);
onBeforeUnmount(() => { ++generation; });
</script>

<style scoped>
.device-settings{max-width:760px;min-width:0;padding-block:var(--ui-space-3) calc(var(--ui-space-8) + env(safe-area-inset-bottom));display:grid;gap:var(--ui-space-3)}
.device-settings__header{display:grid;gap:.55rem}
.device-back{min-width:44px;min-height:44px;width:max-content;display:flex;align-items:center;padding:0 .65rem;color:var(--ui-primary);font-size:var(--ui-text-sm);font-weight:700;text-decoration:none;border-radius:var(--ui-radius-md);background:var(--ui-surface)}
.device-heading{display:flex;justify-content:space-between;align-items:flex-end;gap:.75rem;min-width:0}
.device-heading>div{min-width:0}
.device-heading h1{margin:.15rem 0 0;font-size:clamp(1.35rem,4vw,1.85rem);line-height:1.15;overflow-wrap:anywhere}
.device-settings__header p{max-width:42rem;margin:0;color:var(--ui-text-muted);font-size:var(--ui-text-sm);line-height:1.45}
.device-settings__eyebrow{color:var(--ui-primary);font-size:var(--ui-text-xs);font-weight:750}
.device-heading button{min-width:44px;min-height:44px;flex:0 0 auto;gap:.35rem;white-space:normal}
.device-heading svg,.device-card__icon svg{width:20px;height:20px;flex-shrink:0}
.device-summary{display:flex;align-items:center;gap:var(--ui-space-5);padding:.65rem 1rem;border:1px solid var(--ui-border)}
.device-summary>div{display:flex;align-items:center;gap:.45rem}
.device-summary strong{font-size:var(--ui-text-lg)}
.device-summary span{color:var(--ui-text-muted);font-size:var(--ui-text-sm)}
.device-refresh{margin-left:auto}
.device-list{display:grid;gap:var(--ui-space-3)}
.device-card{min-width:0;padding:var(--ui-space-3);border:1px solid var(--ui-border)}
.device-card--current{border-color:color-mix(in srgb,var(--ui-primary) 50%,var(--ui-border))}
.device-card>header{display:flex;align-items:center;gap:var(--ui-space-2)}
.device-card__icon{width:44px;height:44px;flex:0 0 44px;display:grid;place-items:center;border-radius:var(--ui-radius-md);background:var(--ui-primary-soft);color:var(--ui-primary)}
.device-card__title{min-width:0;flex:1;display:grid;overflow-wrap:anywhere}
.device-card__title>div{display:flex;align-items:center;gap:var(--ui-space-1);flex-wrap:wrap}
.device-card__title small,.session-row small{color:var(--ui-text-muted);font-size:var(--ui-text-xs)}
.current-badge{padding:.2rem .55rem;border-radius:var(--ui-radius-pill);background:var(--ui-success-soft);color:var(--ui-success);font-size:var(--ui-text-xs);font-weight:750}
.session-list{margin-top:.55rem;border-top:1px solid var(--ui-border)}
.session-row{display:flex;align-items:center;gap:.5rem;padding:.55rem 0;border-bottom:1px solid var(--ui-border)}
.session-row:last-child{border-bottom:0;padding-bottom:0}
.session-row>div{flex:1;min-width:0;display:grid;gap:.18rem;overflow-wrap:anywhere}
.session-row strong{font-size:var(--ui-text-sm)}
.text-action{min-height:44px;min-width:44px;padding:.5rem .75rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface);color:var(--ui-text);font-weight:650;font-size:var(--ui-text-sm);white-space:normal}
.text-action.danger{color:var(--ui-danger)}
.text-action:disabled{opacity:.55;cursor:not-allowed}
.device-bulk{display:flex;min-width:0;align-items:center;justify-content:space-between;gap:.75rem;padding:var(--ui-space-3);border:1px solid var(--ui-border)}
.device-bulk p{margin:.25rem 0 0;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}
.device-notice,.device-footnote{display:flex;align-items:flex-start;gap:var(--ui-space-2);padding:var(--ui-space-3);border-radius:var(--ui-radius-md);font-size:var(--ui-text-sm);overflow-wrap:anywhere}
.device-notice{align-items:center;flex-wrap:wrap;margin:0}.device-notice>span{flex:1;min-width:0}
.device-notice .ui-button{min-width:44px;min-height:44px}
.device-notice--danger{background:var(--ui-danger-soft);color:var(--ui-danger)}
.device-notice--success{background:var(--ui-success-soft);color:var(--ui-success)}
.device-stale{margin:0;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}
.device-footnote{color:var(--ui-text-muted)}
.device-loading,.device-empty{min-height:9rem;display:grid;justify-items:center;align-content:center;gap:var(--ui-space-2);color:var(--ui-text-muted);padding:1rem}
.device-skeleton{width:100%;height:1rem;border-radius:var(--ui-radius-pill);background:var(--ui-surface-muted);animation:device-pulse 1.4s ease-in-out infinite alternate}
.device-skeleton:nth-child(2){width:75%}.device-skeleton:nth-child(3){width:45%}
@keyframes device-pulse{to{opacity:.45}}
.device-back:focus-visible,.text-action:focus-visible{outline:2px solid var(--ui-primary);outline-offset:2px}
@media(max-width:680px){
	.device-settings{padding-inline:var(--ui-space-2)}
	.device-heading{align-items:center;gap:.5rem}
	.device-heading button{padding-inline:.6rem;font-size:var(--ui-text-xs)}
	.device-summary{gap:1rem;padding:.6rem .75rem;flex-wrap:wrap}
	.device-card>header{align-items:center;flex-wrap:wrap}
	.device-card>header>.text-action{width:100%;margin-top:.25rem}
	.session-row{align-items:flex-start}
	.session-row .text-action{flex:0 0 auto}
	.device-bulk{flex-direction:column;align-items:stretch}
}
@media(prefers-reduced-motion:reduce){.device-skeleton{animation:none}}
</style>
