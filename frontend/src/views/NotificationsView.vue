<template>
	<main class="notification-shell">
        <header class="activity-header">
            <div class="activity-heading">
                <h1>Уведомления</h1>
                <p>Ответы, встречи и напоминания</p>
            </div>
            <div class="activity-actions">
                <button class="ui-button ui-button--secondary activity-refresh" type="button"
                    :disabled="loading || terminalError || markingAll || pendingRead" aria-label="Обновить уведомления" @click="load()">
                    <ActivityIcon name="refresh" /> <span>{{ loading && hasLoaded ? 'Обновляем…' : 'Обновить' }}</span>
                </button>
                <button class="ui-button ui-button--secondary" type="button"
                    :disabled="!unread || markingAll || pendingRead || loading || terminalError || !hasLoaded" @click="markAll">
                    {{ markingAll ? 'Отмечаем…' : 'Прочитать все' }}
                </button>
            </div>
            <p class="activity-unread" role="status" aria-live="polite">{{ terminalError || (!hasLoaded && errorMessage) ? 'Статус недоступен' : !hasLoaded ? 'Проверяем уведомления…' : unread ? `Непрочитанных: ${unread}` : 'Нет непрочитанных' }}</p>
        </header>
		<details v-if="!terminalError" class="delivery-card">
			<summary class="delivery-summary">
				<span class="delivery-option__icon"><ActivityIcon name="settings" /></span>
				<span><strong>Настройки уведомлений</strong><small>Push, email и звуки</small></span>
				<ActivityIcon name="chevron" class="delivery-chevron" />
			</summary>
			<section class="delivery-content" aria-labelledby="delivery-settings-title">
			<div class="delivery-card__intro">
				<div>
					<span class="eyebrow">Связь вне вкладки</span>
					<h2 id="delivery-settings-title">Как получать ответы и личные сообщения</h2>
					<p>Push для Messenger и ответов на ваши сообщения в Space включается с вашего разрешения. Текст сообщений и имена собеседников не передаются в Push. Общий поток комнат в фоне не рассылается.</p>
				</div>
				<button class="ui-button ui-button--secondary" type="button" :disabled="deliveryLoading" @click="loadDeliverySettings">
					{{ deliveryLoading ? 'Проверяем…' : 'Обновить' }}
				</button>
			</div>

			<div v-if="deliveryError" class="delivery-error" role="alert">{{ deliveryError }}</div>

			<div class="delivery-options">
				<label class="delivery-option">
					<span class="delivery-option__icon"><ActivityIcon name="mail" /></span>
					<span class="delivery-option__copy">
						<strong>Email, если давно не заходили</strong>
						<small>Одно аккуратное агрегированное напоминание после периода отсутствия, с паузой между напоминаниями, а не письмо на каждое сообщение.</small>
					</span>
					<input
						type="checkbox"
						:checked="preferences.email_unread_dm_nudge"
						:disabled="deliveryLoading || savingEmail"
						@change="toggleEmailNudge"
					>
				</label>

				<label class="delivery-option">
					<span class="delivery-option__icon"><ActivityIcon name="reply" /></span>
					<span class="delivery-option__copy">
						<strong>Адресные ответы из Space</strong>
						<small>Отдельный Push, когда отвечают именно вам. Общие сообщения комнат в фоне не рассылаются.</small>
					</span>
					<input type="checkbox" :checked="preferences.web_push_space"
						:disabled="deliveryLoading || !pushState.registered || savingSpacePush"
						@change="toggleSpaceReplyPush" />
				</label>
				<label class="delivery-option">
					<span class="delivery-option__icon"><ActivityIcon name="sound" /></span>
					<span class="delivery-option__copy"><strong>Звук личных сообщений</strong>
						<small>Отдельная мелодия в открытом Web PubChat; системный Push использует настройки устройства.</small></span>
					<input type="checkbox" :checked="preferences.messenger_sound" :disabled="deliveryLoading || savingSound"
						@change="toggleSoundPreference('messenger_sound', $event)" />
				</label>
				<label class="delivery-option">
					<span class="delivery-option__icon"><ActivityIcon name="sound" /></span>
					<span class="delivery-option__copy"><strong>Звук в пространствах</strong>
						<small>Другая мелодия для адресных ответов и сообщений комнат во время работы сайта.</small></span>
					<input type="checkbox" :checked="preferences.space_sound" :disabled="deliveryLoading || savingSound"
						@change="toggleSoundPreference('space_sound', $event)" />
				</label>
				<div class="delivery-option delivery-option--push">
					<span class="delivery-option__icon"><ActivityIcon /></span>
					<span class="delivery-option__copy">
						<strong>Push на этом устройстве</strong>
						<small>{{ pushDescription }}</small>
						<span v-if="pushState.registeredDevices > 0" class="device-count">Подключено устройств: {{ pushState.registeredDevices }}</span>
					</span>
					<button
						v-if="pushState.supported && pushState.serverEnabled && pushState.permission !== 'denied'"
						class="ui-button"
						type="button"
						:class="{ 'ui-button--secondary': pushState.registered }"
						:disabled="deliveryLoading || savingPush"
						@click="toggleWebPush"
					>
						{{ savingPush ? 'Сохраняем…' : (pushState.registered ? 'Отключить на устройстве' : 'Включить push') }}
					</button>
				</div>
			</div>

            <label class="delivery-option">
                <span class="delivery-option__icon"><ActivityIcon name="birthday" /></span>
                <span class="delivery-option__copy">
                    <strong>Дни рождения друзей</strong>
                    <small>Напоминать во внутреннем центре PubChat только о днях рождения друзей, которые разрешили это в настройках. Год рождения не передаётся.</small>
                </span>
                <input type="checkbox" :checked="preferences.friend_birthday_reminders"
                    :disabled="deliveryLoading || savingBirthday" @change="toggleBirthdayReminders" />
            </label>
            <p class="delivery-note">Дни рождения пока доступны во внутреннем центре, без гарантированной доставки в фон. Для системного push необходим транспорт платформы. Разрешение браузера запрашивается только после нажатия «Включить push».</p>
		</section>
		</details>

        <section class="activity-inbox" aria-label="Уведомления PubChat" :aria-busy="loading">
            <div v-if="loading && !hasLoaded" class="activity-skeleton" role="status" aria-label="Синхронизируем напоминания">
                <span class="sr-only">Синхронизируем напоминания…</span>
                <div v-for="row in 3" :key="row" class="skeleton-row" aria-hidden="true">
                    <span class="ui-skeleton skeleton-icon"></span>
                    <span class="skeleton-copy"><span class="ui-skeleton"></span><span class="ui-skeleton"></span></span>
                </div>
            </div>
            <template v-else>
                <div v-if="errorMessage" class="state-card state-card--error" :class="{'state-card--inline': hasLoaded && !terminalError}" role="alert">
                    <strong>{{ terminalError ? 'Уведомления недоступны' : 'Не удалось обновить уведомления' }}</strong>
                    <span>{{ errorMessage }}</span>
                    <span v-if="hasLoaded && !terminalError && items.length">Показаны ранее загруженные уведомления.</span>
                    <button v-if="!terminalError" class="ui-button ui-button--secondary" type="button" :disabled="loading || pendingRead || markingAll" @click="load()">Повторить</button>
                </div>
                <ul v-if="items.length && !terminalError" class="notification-list">
                    <li v-for="item in orderedItems" :key="item.uid">
                        <button type="button" class="notification-card" :class="{ unread: !item.is_read }" :disabled="pendingRead || markingAll" @click="openNotification(item)">
                            <span class="notification-icon" :class="`notification-icon--${iconFor(item)}`"><ActivityIcon :name="iconFor(item)" /></span>
                            <span class="notification-copy">
                                <span class="notification-title-row"><strong>{{ item.title }}</strong><span v-if="!item.is_read" class="unread-dot">Новое</span></span>
                                <span class="notification-body">{{ item.body }}</span>
                                <small>{{ contextLabel(item) }} · {{ formatDate(item.created_at) }}</small>
                            </span>
                            <ActivityIcon v-if="item.context_space_uid" name="chevron" class="notification-chevron" />
                        </button>
                    </li>
                </ul>
                <div v-else-if="!errorMessage" class="state-card">
                    <span class="empty-icon"><ActivityIcon /></span>
                    <strong>Уведомлений пока нет</strong>
                    <span>Здесь будут ответы и напоминания. Выберите встречу в «Жизни пространства», чтобы включить напоминание.</span>
                    <RouterLink class="ui-button" to="/">Найти пространство</RouterLink>
                </div>
            </template>
        </section>
	</main>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { useStore } from 'vuex';

import NotificationService from '@/API/NotificationService';
import ActivityIcon from '@/components/Notifications/ActivityIcon.vue';
import {
	disableMessengerWebPush,
	enableMessengerWebPush,
	webPushCapability,
} from '@/pwa/webPush';

const router = useRouter();
const store = useStore();
const loading = ref(true);
const markingAll = ref(false);
const pendingRead = ref(false);
const errorMessage = ref('');
const hasLoaded = ref(false);
const terminalError = ref(false);
let loadGeneration = 0;
let mounted = true;
let accountGeneration = 0;
const accountUid = computed(() => store.getters.isAuth ? store.getters.getAccount?.uid : null);
const isCurrentAccount = (account, generation) =>
    mounted && Boolean(account) && accountUid.value === account && generation === accountGeneration;
const items = ref([]);
const unread = computed(() => store.getters['notifications/unread']);
const orderedItems = computed(() => [...items.value].sort((a, b) =>
    Number(a.is_read) - Number(b.is_read)
    || new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
));
let refreshTimer = null;

const deliveryLoading = ref(false);
const deliveryError = ref('');
const savingEmail = ref(false);
const savingBirthday = ref(false);
const savingPush = ref(false);
const savingSpacePush = ref(false);
const savingSound = ref(false);
const preferences = ref({
	email_unread_dm_nudge: false,
	friend_birthday_reminders: false,
	web_push_messenger: false,
});
const pushState = ref({
	supported: false,
	serverEnabled: false,
	permission: 'default',
	registered: false,
	registeredDevices: 0,
});

const pushDescription = computed(() => {
	if (!pushState.value.supported) return 'Этот браузер или режим сейчас не предоставляет Web Push. На iPhone/iPad проверьте установленную PWA.';
	if (!pushState.value.serverEnabled) return 'Сервер push пока не настроен. Остальные способы уведомлений продолжают работать.';
	if (pushState.value.permission === 'denied') return 'Уведомления запрещены в настройках браузера. Разрешение нужно изменить там вручную.';
	if (pushState.value.registered) return preferences.value.web_push_space ? 'Push активен для Messenger и ответов в Space (без текста сообщений).' : 'Push включён для Messenger. Включите «Адресные ответы из Space» в настройках.';
	return 'Получать Push о новых личных сообщениях и ответах вам в Space, когда PubChat свёрнут.';
});

const loadDeliverySettings = async () => {
	deliveryLoading.value = true;
	deliveryError.value = '';
	try {
		const [preferenceResponse, capability] = await Promise.all([
			NotificationService.messagePreferences(),
			webPushCapability(),
		]);
		preferences.value = {
			...preferences.value,
			...(preferenceResponse.data?.preferences || {}),
		};
		pushState.value = { ...pushState.value, ...capability };
        store.dispatch('notifications/setSpaceSound', preferences.value.space_sound !== false);
	} catch (error) {
		console.error('Не удалось загрузить настройки внешних уведомлений:', error);
		deliveryError.value = 'Не удалось проверить настройки уведомлений. Попробуйте ещё раз.';
	} finally {
		deliveryLoading.value = false;
	}
};

const toggleEmailNudge = async (event) => {
	const enabled = Boolean(event.target.checked);
	savingEmail.value = true;
	deliveryError.value = '';
	try {
		const response = await NotificationService.updateMessagePreferences({ email_unread_dm_nudge: enabled });
		preferences.value = { ...preferences.value, ...(response.data?.preferences || {}) };
	} catch (error) {
		event.target.checked = !enabled;
		deliveryError.value = 'Не удалось изменить email-напоминания.';
	} finally {
		savingEmail.value = false;
	}
};

const toggleBirthdayReminders = async (event) => {
    const enabled = Boolean(event.target.checked);
    savingBirthday.value = true;
    deliveryError.value = '';
    try {
        const response = await NotificationService.updateMessagePreferences({ friend_birthday_reminders: enabled });
        preferences.value = { ...preferences.value, ...(response.data?.preferences || {}) };
        if (enabled) await load();
    } catch {
        event.target.checked = !enabled;
        deliveryError.value = 'Не удалось изменить напоминания о днях рождения.';
    } finally {
        savingBirthday.value = false;
    }
};

const toggleSpaceReplyPush = async (event) => {
    const enabled = Boolean(event.target.checked);
    savingSpacePush.value = true;
    deliveryError.value = '';
    try {
        const res = await NotificationService.updateMessagePreferences({ web_push_space: enabled });
        preferences.value = { ...preferences.value, ...(res.data?.preferences || {}) };
    } catch {
        event.target.checked = !enabled;
        deliveryError.value = 'Не удалось обновить уведомления об ответах в Space.';
    } finally {
        savingSpacePush.value = false;
    }
};

const toggleSoundPreference = async (name, event) => {
    const enabled = Boolean(event.target.checked);
    savingSound.value = true;
    deliveryError.value = '';
    try {
        const res = await NotificationService.updateMessagePreferences({ [name]: enabled });
        preferences.value = { ...preferences.value, ...(res.data?.preferences || {}) };
        if (name === 'space_sound') {
            store.dispatch('notifications/setSpaceSound', preferences.value.space_sound !== false);
        }
    } catch {
        event.target.checked = !enabled;
        deliveryError.value = 'Не удалось изменить настройки звуков PubChat.';
    } finally {
        savingSound.value = false;
    }
};

const toggleWebPush = async () => {
	savingPush.value = true;
	deliveryError.value = '';
	try {
		if (pushState.value.registered) {
			await disableMessengerWebPush();
			preferences.value.web_push_messenger = false;
			preferences.value.web_push_space = false;
		} else {
			pushState.value = { ...pushState.value, ...(await enableMessengerWebPush()) };
			preferences.value.web_push_messenger = true;
			preferences.value.web_push_space = true;
		}
		pushState.value = { ...pushState.value, ...(await webPushCapability()) };
	} catch (error) {
		const code = error?.message || '';
		if (code === 'web_push_denied') {
			deliveryError.value = 'Браузер запретил уведомления. Разрешить их снова можно в настройках сайта.';
		} else if (code === 'web_push_server_disabled') {
			deliveryError.value = 'Web Push пока не настроен на сервере.';
		} else {
			deliveryError.value = 'Не удалось изменить push-подписку этого устройства.';
		}
		pushState.value = { ...pushState.value, ...(await webPushCapability()) };
	} finally {
		savingPush.value = false;
	}
};

const handleAccessDenial = (error) => {
    const status = error.response?.status;
    if (status !== 401 && status !== 403) return false;
    // Invalidate pending list reads so a response from before the denial cannot restore private notices.
    loadGeneration += 1;
    loading.value = false;
    terminalError.value = true;
    items.value = [];
    store.dispatch('notifications/clearUnread');
    errorMessage.value = 'Доступ к уведомлениям ограничен. Проверьте состояние учётной записи.';
    return true;
};

const load = async ({ silent = false } = {}) => {
    // A background refresh must not supersede the explicit loading state.
    const account = accountUid.value, accountEpoch = accountGeneration;
    if (!isCurrentAccount(account, accountEpoch) || terminalError.value || pendingRead.value || markingAll.value || (silent && loading.value)) return;
    const generation = ++loadGeneration;
    if (!silent) {
        loading.value = true;
        errorMessage.value = '';
    }
    try {
        if (!silent) await store.dispatch('notifications/sync');
        if (!isCurrentAccount(account, accountEpoch) || generation !== loadGeneration) return;
        const response = await NotificationService.list({ limit: 100 });
        if (!isCurrentAccount(account, accountEpoch) || generation !== loadGeneration) return;
        items.value = response.data.notifications || [];
        hasLoaded.value = true;
        terminalError.value = false;
        errorMessage.value = '';
        store.dispatch('notifications/setUnread', response.data.unread || 0);
    } catch (error) {
        if (!isCurrentAccount(account, accountEpoch) || generation !== loadGeneration) return;
        if (!handleAccessDenial(error) && !silent) {
            errorMessage.value = 'Проверьте соединение и попробуйте ещё раз.';
        }
    } finally {
        if (!silent && isCurrentAccount(account, accountEpoch) && generation === loadGeneration) loading.value = false;
    }
};

const markAll = async () => {
    const account = accountUid.value, accountEpoch = accountGeneration;
    if (!isCurrentAccount(account, accountEpoch) || markingAll.value || pendingRead.value || loading.value || terminalError.value) return;
    markingAll.value = true;
    errorMessage.value = '';
    // Ignore any list response started before this mutation.
    loadGeneration += 1;
    try {
        await NotificationService.markAllRead();
        if (!isCurrentAccount(account, accountEpoch) || terminalError.value) return;
        items.value = items.value.map((item) => ({ ...item, is_read: true }));
        store.dispatch('notifications/invalidateUnread');
        store.dispatch('notifications/setUnread', 0);
    } catch (error) {
        if (isCurrentAccount(account, accountEpoch) && !handleAccessDenial(error) && !terminalError.value) {
            errorMessage.value = 'Не удалось обновить состояние уведомлений.';
        }
    } finally {
        if (isCurrentAccount(account, accountEpoch)) markingAll.value = false;
    }
};

const openNotification = async (item) => {
    const account = accountUid.value, accountEpoch = accountGeneration;
    if (!isCurrentAccount(account, accountEpoch) || terminalError.value || pendingRead.value || markingAll.value) return;
    // Only one user-initiated read mutation at a time; repeated clicks cannot
    // send a second PATCH while its outcome is still unknown.
    pendingRead.value = true;
    try {
        if (!item.is_read) {
            try {
                const response = await NotificationService.markRead(item.uid);
                if (!isCurrentAccount(account, accountEpoch) || terminalError.value) return;
                // A list that began before the confirmed read is now stale.
                loadGeneration += 1;
                loading.value = false;
                const index = items.value.findIndex((candidate) => candidate.uid === item.uid);
                if (index >= 0) items.value[index] = response.data.notification;
                await store.dispatch('notifications/reconcileUnread');
            } catch (error) {
                if (!isCurrentAccount(account, accountEpoch) || handleAccessDenial(error) || terminalError.value) return;
                // Navigation stays useful even if read-state update temporarily fails.
            }
        }
        if (isCurrentAccount(account, accountEpoch) && !terminalError.value && item.context_space_uid) {
            await router.push({
                name: item.kind === 'space_reply' ? 'space' : 'space-life',
                params: { uid: item.context_space_uid },
            });
        }
    } finally {
        if (isCurrentAccount(account, accountEpoch)) pendingRead.value = false;
    }
};

const formatDate = (value) => value
	? new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(value))
	: 'только что';
const iconFor = (item) => ({ space_reply: 'reply', activity_reminder: 'calendar', friend_birthday: 'birthday' }[item.kind] || 'bell');
const contextLabel = (item) => item.occurrence_starts_at
	? `Встреча ${new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(item.occurrence_starts_at))}`
	: 'PubChat';

const refreshWhileVisible = () => {
    if (document.visibilityState === 'visible') load({ silent: true });
};
onMounted(() => {
    load();
    loadDeliverySettings();
    refreshTimer = window.setInterval(refreshWhileVisible, 30000);
    document.addEventListener('visibilitychange', refreshWhileVisible);
    window.addEventListener('pubchat:notifications-changed', refreshWhileVisible);
});
watch(accountUid, (next) => {
    accountGeneration += 1;
    loadGeneration += 1;
    items.value = [];
    hasLoaded.value = false;
    terminalError.value = false;
    loading.value = Boolean(next);
    pendingRead.value = false;
    markingAll.value = false;
    errorMessage.value = '';
    if (next && mounted) load();
}, { flush: 'sync' });
onUnmounted(() => {
    mounted = false;
    loadGeneration += 1;
    if (refreshTimer) window.clearInterval(refreshTimer);
    document.removeEventListener('visibilitychange', refreshWhileVisible);
    window.removeEventListener('pubchat:notifications-changed', refreshWhileVisible);
});
</script>

<style scoped>
.notification-shell {
    width: min(100%, 52rem);
    min-width: 0;
    margin-inline: auto;
    display: grid;
    gap: var(--ui-space-3);
    padding-bottom: var(--ui-space-8);
    color: var(--ui-text);
}
.activity-header {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    gap: var(--ui-space-2) var(--ui-space-4);
    padding: var(--ui-space-4);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-lg);
    background: var(--ui-surface);
}
.activity-heading h1 { margin: 0; font-size: clamp(var(--ui-text-xl), 3vw, var(--ui-text-2xl)); line-height: 1.25; }
.activity-heading p { margin: var(--ui-space-1) 0 0; color: var(--ui-text-muted); font-size: var(--ui-text-sm); }
.activity-actions { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); }
.activity-actions .ui-button { padding-inline: var(--ui-space-3); font-size: var(--ui-text-sm); }
.activity-refresh { min-width: 44px; }
.activity-unread { grid-column: 1 / -1; margin: 0; color: var(--ui-text-muted); font-size: var(--ui-text-sm); }
.delivery-card, .activity-inbox {
    min-width: 0;
    background: var(--ui-surface);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-lg);
}
.delivery-summary {
    list-style: none;
    display: grid;
    grid-template-columns: auto minmax(0,1fr) auto;
    align-items: center;
    gap: var(--ui-space-3);
    min-height: 56px;
    padding: var(--ui-space-2) var(--ui-space-3);
    border-radius: var(--ui-radius-lg);
    cursor: pointer;
}
.delivery-summary::-webkit-details-marker { display: none; }
.delivery-card:not([open]) .delivery-content { display: none; }
.delivery-summary strong, .delivery-summary small { display: block; }
.delivery-summary small { margin-top: 2px; color: var(--ui-text-muted); font-size: var(--ui-text-xs); }
.delivery-chevron { color: var(--ui-text-muted); }
.delivery-card[open] .delivery-chevron { transform: rotate(90deg); }
.delivery-content { padding: var(--ui-space-3); border-top: 1px solid var(--ui-border); display: grid; gap: var(--ui-space-3); }
.delivery-card__intro { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--ui-space-3); }
.delivery-card__intro > div { min-width: 0; flex: 1 1 14rem; }
.eyebrow { color: var(--ui-primary); font-size: var(--ui-text-xs); font-weight: 700; }
.delivery-card h2 { margin: .25rem 0 0; font-size: var(--ui-text-lg); line-height: 1.35; }
.delivery-card__intro p { margin: var(--ui-space-2) 0 0; color: var(--ui-text-muted); font-size: var(--ui-text-sm); line-height: 1.5; }
.delivery-options { display: grid; gap: var(--ui-space-2); }
.delivery-option {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--ui-space-3);
    min-height: 44px;
    padding: var(--ui-space-3);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-md);
    background: var(--ui-surface-muted);
}
label.delivery-option { cursor: pointer; }
label.delivery-option:focus-within { outline: 2px solid var(--ui-focus); outline-offset: 2px; }
.delivery-option__icon, .notification-icon {
    width: 2.5rem; height: 2.5rem;
    display: grid; place-items: center;
    border-radius: var(--ui-radius-md);
    background: var(--ui-primary-soft); color: var(--ui-primary);
}
.delivery-option__copy { min-width: 0; display: grid; gap: var(--ui-space-1); overflow-wrap: anywhere; }
.delivery-option__copy small { color: var(--ui-text-muted); font-size: var(--ui-text-sm); line-height: 1.4; }
.delivery-option input[type="checkbox"] { width: 1.25rem; height: 1.25rem; margin: 0; accent-color: var(--ui-primary); }
.delivery-note, .device-count { margin: 0; color: var(--ui-text-muted); font-size: var(--ui-text-xs); line-height: 1.5; }
.delivery-error { padding: var(--ui-space-3); border-radius: var(--ui-radius-md); background: var(--ui-danger-soft); color: var(--ui-text); }
.activity-inbox { overflow: visible; padding: var(--ui-space-2); }
.notification-list { display: grid; gap: var(--ui-space-2); list-style: none; margin: 0; padding: 0; }
.notification-list li { min-width: 0; }
.notification-card {
    width: 100%; min-height: 72px;
    display: grid;
    grid-template-columns: auto minmax(0,1fr) auto;
    align-items: start;
    gap: var(--ui-space-3);
    padding: var(--ui-space-3);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-md);
    background: var(--ui-surface);
    color: var(--ui-text);
    text-align: left;
    cursor: pointer;
}
.notification-card.unread { background: color-mix(in srgb, var(--ui-primary-soft) 48%, var(--ui-surface)); border-color: color-mix(in srgb,var(--ui-primary) 32%,var(--ui-border)); }
.notification-card:hover, .delivery-summary:hover { border-color: var(--ui-border-strong); background: var(--ui-surface-muted); }
.notification-icon { border-radius: 50%; }
.notification-icon--reply { color: var(--ui-info); background: var(--ui-info-soft); }
.notification-icon--birthday { color: var(--ui-warning); background: var(--ui-warning-soft); }
.notification-copy { min-width: 0; display: grid; gap: var(--ui-space-1); overflow-wrap: anywhere; }
.notification-title-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: var(--ui-space-1) var(--ui-space-2); }
.notification-title-row strong { font-size: var(--ui-text-md); line-height: 1.3; }
.unread-dot { padding: 2px 6px; border-radius: var(--ui-radius-pill); background: var(--ui-primary-soft); color: var(--ui-text); font-size: var(--ui-text-xs); font-weight: 700; }
.notification-body { color: var(--ui-text); font-size: var(--ui-text-sm); line-height: 1.45; }
.notification-copy small { color: var(--ui-text-muted); font-size: var(--ui-text-xs); line-height: 1.4; }
.notification-chevron { align-self: center; color: var(--ui-text-muted); }
.state-card { min-height: 14rem; display: grid; place-items: center; align-content: center; gap: var(--ui-space-3); padding: var(--ui-space-5); color: var(--ui-text-muted); text-align: center; }
.state-card strong { color: var(--ui-text); font-size: var(--ui-text-lg); }
.state-card span { max-width: 30rem; }
.state-card--error { background: var(--ui-danger-soft); border-radius: var(--ui-radius-md); color: var(--ui-text); }
.state-card--inline { min-height: 0; margin-bottom: var(--ui-space-2); padding: var(--ui-space-3); text-align: left; justify-items: start; }
.empty-icon { width: 4.5rem; height: 4.5rem; display: grid; place-items: center; border-radius: 50%; background: var(--ui-primary-soft); color: var(--ui-primary); }
.empty-icon svg { width: 2rem; height: 2rem; }
.activity-skeleton { display: grid; gap: var(--ui-space-2); }
.skeleton-row { min-height: 76px; padding: var(--ui-space-3); display: flex; align-items: center; gap: var(--ui-space-3); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-md); }
.skeleton-icon { width: 2.5rem; height: 2.5rem; flex: 0 0 auto; border-radius: 50%; }
.skeleton-copy { flex: 1; display: grid; gap: var(--ui-space-2); }
.skeleton-copy span { height: .85rem; border-radius: var(--ui-radius-pill); }
.skeleton-copy span:first-child { width: 58%; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (max-width: 680px) {
    .activity-header { grid-template-columns: minmax(0,1fr); gap: var(--ui-space-2); padding: var(--ui-space-3); }
    .activity-actions { grid-row: 3; }
    .activity-unread { grid-row: 2; }
    .activity-actions .ui-button { flex: 1 1 auto; }
    .delivery-option--push > button { grid-column: 2 / -1; width: 100%; }
    .delivery-option { gap: var(--ui-space-2); }
    .notification-card { grid-template-columns: auto minmax(0,1fr); gap: var(--ui-space-2); }
    .notification-chevron { display: none; }
}
@media (prefers-reduced-motion: reduce) {
    .activity-skeleton .ui-skeleton::after { animation: none; }
}
</style>
