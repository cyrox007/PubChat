<template>
    <main class="people-shell">
        <header class="people-hero">
            <div>
                <h1>Люди</h1>
                <p>Найдите собеседников.</p>
            </div>
            <nav class="people-links" aria-label="Социальные связи">
                <RouterLink class="ui-button ui-button--secondary" :to="{ name: 'friends' }">Друзья и заявки</RouterLink>
                <RouterLink class="ui-button ui-button--secondary" :to="{ name: 'invitations' }">Приглашения</RouterLink>
            </nav>
        </header>

        <section class="people-toolbar" aria-label="Поиск людей">
            <form class="search-box" @submit.prevent="submitSearch">
                <input ref="searchInput" v-model.trim="searchQuery" type="search" maxlength="80" aria-label="Поиск людей" placeholder="Имя, @handle или интересы" />
                <button v-if="searchQuery" class="clear-search" type="button" aria-label="Очистить поиск" @click="clearSearch">×</button>
                <button class="ui-button search-submit" type="submit">Найти</button>
            </form>
            <div class="intent-filter" role="group" aria-label="Намерение общения">
                <button type="button" class="filter-chip filter-chip--live" :class="{ active: availableNow }" :aria-pressed="availableNow" @click="toggleAvailableNow">Открыты сейчас</button>
                <button v-for="item in intentOptions" :key="item.value || 'all'" type="button" class="filter-chip" :class="{ active: intent === item.value }" :aria-pressed="intent === item.value" @click="setIntent(item.value)">{{ item.label }}</button>
            </div>
        </section>

        <details class="live-intent" :class="{ 'live-intent--active': liveAvailability }">
            <summary class="disclosure-summary">
                <span class="disclosure-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/><path d="M8 9h8m-8 4h5"/></svg></span>
                <span class="disclosure-copy">
                    <strong>{{ liveAvailability ? ({ open: 'Вы готовы поговорить', meet: 'Вы хотите познакомиться', games: 'Вы ищете игру' }[liveAvailability.intent] || 'Вы открыты сейчас') : 'Открыт к общению?' }}</strong>
                    <small>{{ availabilityLoading ? 'Проверяем временный статус…' : availabilityError ? 'Статус не удалось проверить' : liveAvailability ? `До ${availabilityUntil(liveAvailability.expires_at)}` : 'Включить временный статус' }}</small>
                </span>
                <span class="disclosure-chevron" aria-hidden="true">›</span>
            </summary>
            <div class="disclosure-content">
                <p v-if="availabilityLoading" role="status">Проверяем временный статус…</p>
                <div v-else-if="availabilityError" class="notice notice--error" role="alert">
                    <span>Не удалось проверить временный статус.</span><button class="ui-button ui-button--secondary" type="button" @click="loadAvailability">Повторить</button>
                </div>
                <template v-else>
                    <p>Временный статус основного образа. Он отключится автоматически и не меняет постоянное намерение.</p>
                    <form class="live-intent__form" @submit.prevent="saveAvailability">
                        <fieldset class="live-intent__choices" :disabled="availabilityBusy">
                            <legend>Чем хотите заняться?</legend>
                            <label v-for="item in liveIntentOptions" :key="item.value" :class="{ active: liveIntent === item.value }">
                                <input v-model="liveIntent" type="radio" name="live-intent" :value="item.value" />{{ item.label }}
                            </label>
                        </fieldset>
                        <div class="live-intent__fields">
                            <label>О чём хочется поговорить (необязательно)<input v-model.trim="liveNote" type="text" maxlength="120" :disabled="availabilityBusy" /></label>
                            <label>Срок временного статуса<select v-model.number="liveDuration" :disabled="availabilityBusy">
                                <option :value="30">30 минут</option><option :value="120">2 часа</option><option :value="480">8 часов</option>
                            </select></label>
                            <button class="ui-button" type="submit" :disabled="availabilityBusy">{{ availabilityBusy ? 'Сохраняем…' : liveAvailability ? 'Обновить' : 'Я открыт сейчас' }}</button>
                            <button v-if="liveAvailability" class="ui-button ui-button--secondary" type="button" :disabled="availabilityBusy" @click="clearAvailability">Завершить</button>
                        </div>
                    </form>
                </template>
            </div>
        </details>

        <details v-if="manageableSpaces.length" class="invite-context">
            <summary class="disclosure-summary">
                <span class="disclosure-icon" aria-hidden="true">+</span>
                <span class="disclosure-copy"><strong>Пригласить в пространство</strong><small>{{ inviteSpaceName || 'Выбрать пространство' }}</small></span>
                <span class="disclosure-chevron" aria-hidden="true">›</span>
            </summary>
            <div class="disclosure-content">
                <p>Выберите пространство — на карточках людей появится действие приглашения.</p>
                <select v-model="inviteSpaceUid" aria-label="Пространство для приглашения">
                    <option value="">Не выбрано</option><option v-for="space in manageableSpaces" :key="space.uid" :value="space.uid">{{ space.name }}</option>
                </select>
            </div>
        </details>

        <div v-if="notice" class="notice" :class="`notice--${notice.type}`" :role="notice.type === 'error' ? 'alert' : 'status'">{{ notice.message }}</div>
        <section class="people-results" aria-label="Люди PubChat" :aria-busy="loading || loadingMore">
            <p v-if="hasLoaded && !terminalError" class="result-count" role="status">{{ loading ? 'Обновляем…' : `Найдено: ${total}` }}</p>
            <div v-if="loading && !hasLoaded" class="people-grid skeleton-grid" role="status" aria-label="Ищем людей">
                <span class="sr-only">Ищем людей…</span>
                <div v-for="n in 3" :key="n" class="person-card skeleton-card" aria-hidden="true"><span class="ui-skeleton skeleton-avatar"></span><span class="skeleton-copy"><span class="ui-skeleton"></span><span class="ui-skeleton"></span></span></div>
            </div>
            <template v-else>
                <div v-if="loadError" class="state-block state-block--error" :class="{ 'state-block--inline': hasLoaded && people.length && !terminalError }" role="alert">
                    <strong>{{ terminalError ? 'Поиск недоступен' : 'Не удалось загрузить людей' }}</strong><span>{{ loadError }}</span>
                    <span v-if="hasLoaded && people.length && !terminalError">Показаны ранее загруженные результаты этого поиска.</span>
                    <button v-if="!terminalError" class="ui-button ui-button--secondary" type="button" :disabled="loading" @click="loadPeople()">Повторить</button>
                </div>
                <div v-if="people.length && !terminalError" class="people-grid">
                    <article v-for="person in people" :key="person.account_uid" class="person-card" :class="{ 'person-card--live': person.availability }">
                        <div class="person-card__identity">
                            <RouterLink :to="{ name: 'UserProfile', params: { uid: person.account_uid } }" class="person-link">
                                <span class="person-avatar"><img v-if="person.avatar" :src="publicAssetUrl(person.avatar)" alt="" /><span v-else>{{ avatarFallback(person.display_name || person.handle) }}</span></span>
                                <span class="person-title"><strong>{{ person.display_name || person.handle || 'Участник PubChat' }}</strong><small v-if="person.handle">@{{ person.handle }}</small></span>
                            </RouterLink>
                            <span v-if="person.availability" class="live-badge">{{ liveIntentLabel(person.availability.intent) }}</span>
                            <span v-else class="intent-badge">{{ intentLabel(person.social_intent) }}</span>
                        </div>
                        <p v-if="person.availability?.note" class="live-note">«{{ person.availability.note }}»</p>
                        <p class="person-bio">{{ person.bio || 'Пока без описания.' }}</p>
                        <div v-if="person.city || person.country" class="person-location">{{ [person.city, person.country].filter(Boolean).join(', ') }}</div>
                        <div v-if="person.relationship?.friends || person.relationship?.friend_request || person.relationship?.followed_by" class="relationship-state">
                            <span v-if="person.relationship?.friends">Вы друзья</span><span v-else-if="person.relationship?.friend_request === 'incoming'">Хочет дружить</span><span v-else-if="person.relationship?.friend_request === 'outgoing'">Запрос отправлен</span><span v-if="person.relationship?.followed_by">Следит за вами</span>
                        </div>
                        <footer class="person-actions">
                            <button type="button" class="ui-button ui-button--secondary" :disabled="!!busyUid || loading || !!loadError" @click="toggleFollow(person)">{{ person.relationship?.following ? 'Отписаться' : 'Следить' }}</button>
                            <button type="button" class="ui-button" :class="{ 'ui-button--secondary': person.relationship?.friends || person.relationship?.friend_request }" :disabled="!!busyUid || loading || !!loadError" @click="friendAction(person)">{{ friendActionLabel(person) }}</button>
                            <button v-if="inviteSpaceUid" type="button" class="ui-button ui-button--secondary invite-action" :disabled="!!busyUid || loading || !!loadError" @click="invitePerson(person)">Пригласить</button>
                            <button type="button" class="ui-button ui-button--secondary icon-danger" :disabled="!!busyUid || loading || !!loadError" :aria-label="`Заблокировать пользователя ${person.display_name || person.handle || 'PubChat'}`" title="Заблокировать пользователя" @click="blockPerson(person)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8"/><path d="m6.5 6.5 11 11"/></svg></button>
                        </footer>
                    </article>
                </div>
                <div v-else-if="!loadError" class="state-block">
                    <span class="empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6"/><path d="m15 15 6 6"/></svg></span>
                    <strong>Никого не нашли</strong>
                    <span>{{ availableNow ? 'Сейчас никто из доступных вам людей не обозначил готовность к общению. Попробуйте позже или отключите фильтр.' : 'Измените запрос или фильтр. Закрытые и заблокированные профили намеренно не попадают в выдачу.' }}</span>
                    <button v-if="searchQuery || intent || availableNow" class="ui-button ui-button--secondary" type="button" @click="clearFilters">Сбросить фильтры</button>
                </div>
            </template>
            <button v-if="people.length < total && !loading && !loadError" type="button" class="load-more ui-button ui-button--secondary" :disabled="loadingMore" @click="loadMore">{{ loadingMore ? 'Загружаем…' : 'Показать ещё' }}</button>
        </section>
    </main>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useStore } from 'vuex';
import { RouterLink, useRoute } from 'vue-router';

import SocialService from '@/API/SocialService';
import SpacesService from '@/API/SpacesService';
import { publicAssetUrl } from '@/utils/publicAssetUrl';

const route = useRoute();
const store = useStore();
const identityScope = computed(() => {
    const account = store.getters.getAccount?.uid;
    const persona = store.getters.getPersona?.uid;
    return store.getters.isAuth && store.getters.isIdentityValidated && account && persona
        ? JSON.stringify([account, persona, store.getters.getIdentity?.role, store.getters.getAccessRestriction]) : null;
});
const people = ref([]);
const total = ref(0);
const loading = ref(true);
const loadingMore = ref(false);
const searchQuery = ref('');
const appliedQuery = ref('');
const searchInput = ref(null);
const hasLoaded = ref(false);
const loadError = ref('');
const terminalError = ref(false);
let loadedKey = null;
let loadGeneration = 0;
let mounted = false;
let surfaceEpoch = 0;
const currentScope = (epoch) => mounted && identityScope.value && epoch === surfaceEpoch;
const intent = ref(null);
const availableNow = ref(false);
const manageableSpaces = ref([]);
const inviteSpaceUid = ref('');
const inviteSpaceName = computed(() => manageableSpaces.value.find(space => space.uid === inviteSpaceUid.value)?.name || '');
const busyUid = ref(null);
const notice = ref(null);
const liveAvailability = ref(null);
const liveIntent = ref('open');
const liveDuration = ref(120);
const liveNote = ref('');
const availabilityBusy = ref(false);
const availabilityLoading = ref(true);
const availabilityError = ref(false);

const intentOptions = [
	{ value: null, label: 'Все' },
	{ value: 'open', label: 'Пообщаться' },
	{ value: 'meet', label: 'Знакомства' },
	{ value: 'games', label: 'Игры' },
	{ value: 'friends', label: 'Знакомые' },
	{ value: 'quiet', label: 'Спокойно' },
];
const liveIntentOptions = [
	{ value: 'open', label: 'Поговорить' },
	{ value: 'meet', label: 'Познакомиться' },
	{ value: 'games', label: 'Поиграть' },
];

const showNotice = (message, type = 'success') => {
	notice.value = { message, type };
	const shown = notice.value;
	window.setTimeout(() => { if (notice.value === shown) notice.value = null; }, 3500);
};

const loadAvailability = async () => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch)) return;
	availabilityLoading.value = true;
	availabilityError.value = false;
	try {
		const response = await SocialService.availability();
		if (!currentScope(epoch)) return;
		liveAvailability.value = response.data.availability || null;
		if (liveAvailability.value) {
			liveIntent.value = liveAvailability.value.intent;
			liveNote.value = liveAvailability.value.note || '';
		}
	} catch (error) {
		if (currentScope(epoch)) availabilityError.value = true;
	} finally { if (currentScope(epoch)) availabilityLoading.value = false; }
};

const saveAvailability = async () => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch) || availabilityBusy.value || availabilityLoading.value || availabilityError.value) return;
	availabilityBusy.value = true;
	try {
		const response = await SocialService.setAvailability({ intent: liveIntent.value, duration_minutes: liveDuration.value, note: liveNote.value || null });
		if (!currentScope(epoch)) return;
		liveAvailability.value = response.data.availability;
		showNotice('Временный статус общения включён. Он отключится автоматически.');
		await loadPeople();
	} catch (error) {
		if (currentScope(epoch)) showNotice('Не удалось обновить временный статус.', 'error');
	} finally { if (currentScope(epoch)) availabilityBusy.value = false; }
};

const clearAvailability = async () => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch) || availabilityBusy.value || availabilityLoading.value || availabilityError.value) return;
	availabilityBusy.value = true;
	try {
		await SocialService.clearAvailability();
		if (!currentScope(epoch)) return;
		liveAvailability.value = null;
		liveNote.value = '';
		showNotice('Временный статус завершён.');
		await loadPeople();
	} catch (error) {
		if (currentScope(epoch)) showNotice('Не удалось завершить временный статус.', 'error');
	} finally { if (currentScope(epoch)) availabilityBusy.value = false; }
};

const loadManageableSpaces = async () => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch)) return;
	try {
		const response = await SpacesService.list({ limit: 50 });
		if (!currentScope(epoch)) return;
		manageableSpaces.value = (response.data.spaces || []).filter((space) => space.can_manage && space.viewer_membership?.status === 'active');
		const requested = String(route.query.inviteTo || '');
		if (requested && manageableSpaces.value.some((space) => space.uid === requested)) inviteSpaceUid.value = requested;
	} catch (error) {
		if (currentScope(epoch)) { manageableSpaces.value = []; inviteSpaceUid.value = ''; }
	}
};

const loadPeople = async ({ append = false } = {}) => {
    const epoch = surfaceEpoch;
    if (!currentScope(epoch)) return;
    const params = { q: appliedQuery.value || undefined, social_intent: intent.value || undefined, available_now: availableNow.value || undefined, limit: 30 };
    const key = JSON.stringify(params);
    if (append && (loading.value || loadingMore.value || loadedKey !== key || loadError.value)) return;
    const generation = ++loadGeneration;
    if (append) loadingMore.value = true;
    else {
        loading.value = true;
        loadingMore.value = false;
        // Never retain old-filter rows under a newly submitted filter.
        if (loadedKey !== key) { people.value = []; total.value = 0; hasLoaded.value = false; }
    }
    loadError.value = '';
    terminalError.value = false;
    try {
        const offset = append ? people.value.length : 0;
        const response = await SocialService.discover({ ...params, offset });
        if (!currentScope(epoch) || generation !== loadGeneration) return;
        const items = response.data.people || [];
        people.value = append ? [...people.value, ...items] : items;
        total.value = response.data.pagination?.total ?? people.value.length;
        loadedKey = key;
        hasLoaded.value = true;
    } catch (error) {
        if (!currentScope(epoch) || generation !== loadGeneration) return;
        const status = error.response?.status;
        if (status === 401 || status === 403) {
            people.value = []; total.value = 0; hasLoaded.value = false; loadedKey = null;
            terminalError.value = true;
            loadError.value = 'Проверьте доступ к учётной записи.';
        } else { loadError.value = 'Проверьте соединение и попробуйте ещё раз.'; }
    } finally {
        if (currentScope(epoch) && generation === loadGeneration) { loading.value = false; loadingMore.value = false; }
    }
};

const patchRelationship = (person, relationship) => {
    const current = people.value.find(item => item.account_uid === person.account_uid);
    if (current) current.relationship = { ...(current.relationship || {}), ...relationship };
};
const toggleFollow = async (person) => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch) || busyUid.value || loading.value || loadError.value) return;
	busyUid.value = person.account_uid;
	const generation = loadGeneration;
	try {
		const response = person.relationship?.following ? await SocialService.unfollow(person.account_uid) : await SocialService.follow(person.account_uid);
		if (!currentScope(epoch)) return;
		patchRelationship(person, response.data.relationship);
		if (generation !== loadGeneration) await loadPeople();
	} catch (error) { if (currentScope(epoch)) showNotice('Не удалось изменить подписку.', 'error'); }
	finally { if (currentScope(epoch)) busyUid.value = null; }
};

const friendAction = async (person) => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch) || busyUid.value || loading.value || loadError.value) return;
	let action = 'request';
	if (person.relationship?.friends) action = 'remove';
	else if (person.relationship?.friend_request === 'incoming') action = 'accept';
	else if (person.relationship?.friend_request === 'outgoing') action = 'remove';
	busyUid.value = person.account_uid;
	const generation = loadGeneration;
	try {
		const response = await SocialService.friendAction(person.account_uid, action);
		if (!currentScope(epoch)) return;
		patchRelationship(person, response.data.relationship);
		if (generation !== loadGeneration) await loadPeople();
	} catch (error) { if (currentScope(epoch)) showNotice('Не удалось изменить статус дружбы.', 'error'); }
	finally { if (currentScope(epoch)) busyUid.value = null; }
};

const invitePerson = async (person) => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch) || !inviteSpaceUid.value || busyUid.value || loading.value || loadError.value) return;
	busyUid.value = person.account_uid;
	try {
		const spaceUid = inviteSpaceUid.value;
		await SpacesService.invite(spaceUid, person.account_uid);
		if (!currentScope(epoch)) return;
		const space = manageableSpaces.value.find((item) => item.uid === spaceUid);
		showNotice(`Приглашение в «${space?.name || 'пространство'}» отправлено.`);
	} catch (error) {
		const type = error.response?.data?.detail?.error_type;
		const message = type === 'invitee_already_member' ? 'Этот человек уже участник пространства.' : type === 'social_relationship_blocked' ? 'Приглашение недоступно из-за блокировки.' : 'Не удалось отправить приглашение.';
		if (currentScope(epoch)) showNotice(message, 'error');
	} finally { if (currentScope(epoch)) busyUid.value = null; }
};

const blockPerson = async (person) => {
	const epoch = surfaceEpoch;
	if (!currentScope(epoch) || busyUid.value || loading.value || loadError.value) return;
	if (!window.confirm(`Заблокировать ${person.display_name || person.handle || 'пользователя'}?`)) return;
	busyUid.value = person.account_uid;
	try {
		await SocialService.block(person.account_uid);
		if (!currentScope(epoch)) return;
		if (people.value.some(item => item.account_uid === person.account_uid)) {
			people.value = people.value.filter(item => item.account_uid !== person.account_uid);
			total.value = Math.max(0, total.value - 1);
		}
		showNotice('Пользователь заблокирован и скрыт из результатов.');
		// A discovery request started before the block cannot restore the row.
		await loadPeople();
		await nextTick();
		if (currentScope(epoch)) searchInput.value?.focus({ preventScroll: true });
	} catch (error) { if (currentScope(epoch)) showNotice('Не удалось заблокировать пользователя.', 'error'); }
	finally { if (currentScope(epoch)) busyUid.value = null; }
};

const submitSearch = () => { appliedQuery.value = searchQuery.value; return loadPeople(); };
const setIntent = (value) => { intent.value = value; return submitSearch(); };
const toggleAvailableNow = () => { availableNow.value = !availableNow.value; return submitSearch(); };
const clearSearch = async () => { searchQuery.value = ''; const pending = submitSearch(); await nextTick(); searchInput.value?.focus({ preventScroll: true }); return pending; };
const clearFilters = async () => { searchQuery.value = ''; intent.value = null; availableNow.value = false; const pending = submitSearch(); await nextTick(); searchInput.value?.focus({ preventScroll: true }); return pending; };
const loadMore = () => loadPeople({ append: true });
const friendActionLabel = (person) => person.relationship?.friends ? 'Убрать из друзей' : person.relationship?.friend_request === 'incoming' ? 'Принять дружбу' : person.relationship?.friend_request === 'outgoing' ? 'Отменить запрос' : 'Добавить в друзья';
const intentLabel = (value) => ({ open: 'Хочет пообщаться', meet: 'Открыт знакомствам', games: 'Ищет компанию для игры', friends: 'Общается со знакомыми', quiet: 'Спокойный режим' }[value] || 'Открыт общению');
const liveIntentLabel = (value) => ({ open: 'Готов поговорить', meet: 'Хочет познакомиться', games: 'Ищет игру' }[value] || 'Открыт сейчас');
const availabilityUntil = (value) => {
	const raw = String(value || '');
	const date = new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(raw) ? raw : `${raw}Z`);
	return Number.isNaN(date.getTime()) ? 'окончания срока' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};
const avatarFallback = (value = '?') => String(value || '?').slice(0, 1).toUpperCase();

const resetScope = () => {
    surfaceEpoch += 1; loadGeneration += 1;
    people.value = []; total.value = 0; loadedKey = null; hasLoaded.value = false;
    loading.value = true; loadingMore.value = false; loadError.value = ''; terminalError.value = false;
    searchQuery.value = ''; appliedQuery.value = ''; intent.value = null; availableNow.value = false;
    manageableSpaces.value = []; inviteSpaceUid.value = ''; busyUid.value = null; notice.value = null;
    liveAvailability.value = null; liveIntent.value = 'open'; liveDuration.value = 120; liveNote.value = '';
    availabilityBusy.value = false; availabilityLoading.value = true; availabilityError.value = false;
    if (identityScope.value) { void loadManageableSpaces(); void loadAvailability(); void loadPeople(); }
};
onMounted(() => { mounted = true; resetScope(); });
watch(identityScope, () => { if (mounted) resetScope(); }, { flush: 'sync' });
onUnmounted(() => { mounted = false; surfaceEpoch += 1; loadGeneration += 1; });
</script>

<style scoped>
.people-shell { width: min(100%, 72rem); min-width: 0; margin-inline: auto; display: grid; gap: var(--ui-space-3); padding-bottom: var(--ui-space-8); color: var(--ui-text); }
.people-hero, .people-toolbar, .live-intent, .invite-context, .person-card, .state-block { min-width: 0; background: var(--ui-surface); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-lg); }
.people-hero { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--ui-space-3); padding: var(--ui-space-4); }
.people-hero h1 { margin: 0; font-size: clamp(var(--ui-text-xl), 3vw, var(--ui-text-2xl)); line-height: 1.25; }
.people-hero p { margin: var(--ui-space-1) 0 0; color: var(--ui-text-muted); font-size: var(--ui-text-sm); }
.people-links { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); }
.people-links .ui-button, .person-actions .ui-button { min-height: 44px; padding-inline: var(--ui-space-3); font-size: var(--ui-text-sm); }
.people-toolbar { padding: var(--ui-space-2); display: grid; gap: var(--ui-space-2); }
.search-box { display: flex; align-items: center; min-width: 0; min-height: 44px; padding: 2px; gap: var(--ui-space-1); background: var(--ui-surface-muted); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-md); }
.search-box input { width: 0; min-width: 0; flex: 1 1 auto; min-height: 44px; padding-inline: var(--ui-space-2); border: 0; background: transparent; color: var(--ui-text); font: inherit; }
.search-box input::-webkit-search-cancel-button { display: none; }
.search-box:focus-within { border-color: var(--ui-focus); }
.clear-search { flex: 0 0 44px; width: 44px; height: 44px; border: 0; background: transparent; color: var(--ui-text); font-size: 1.4rem; cursor: pointer; }
.search-submit { min-width: 44px; padding-inline: var(--ui-space-3); font-size: var(--ui-text-sm); }
.intent-filter { display: flex; min-width: 0; gap: var(--ui-space-2); overflow-x: auto; padding: 2px 2px var(--ui-space-1); }
.filter-chip { flex: 0 0 auto; min-height: 44px; min-width: 44px; padding-inline: var(--ui-space-3); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-pill); background: var(--ui-surface); color: var(--ui-text-muted); font: inherit; font-size: var(--ui-text-sm); font-weight: 650; cursor: pointer; }
.filter-chip.active { background: var(--ui-primary-soft); color: var(--ui-text); border-color: var(--ui-primary); }
.filter-chip--live.active { background: var(--ui-success-soft); color: var(--ui-text); border-color: var(--ui-success); }
.disclosure-summary { display: grid; grid-template-columns: auto minmax(0,1fr) auto; gap: var(--ui-space-3); align-items: center; min-height: 56px; padding: var(--ui-space-2) var(--ui-space-3); cursor: pointer; list-style: none; border-radius: var(--ui-radius-lg); }
.disclosure-summary::-webkit-details-marker { display: none; }
.live-intent:not([open]) .disclosure-content, .invite-context:not([open]) .disclosure-content { display: none; }
.disclosure-icon { width: 2.5rem; height: 2.5rem; flex: 0 0 auto; display: grid; place-items: center; background: var(--ui-primary-soft); color: var(--ui-primary); border-radius: var(--ui-radius-md); font-weight: 750; font-size: 1.3rem; }
.disclosure-icon svg, .empty-icon svg { width: 1.25rem; height: 1.25rem; }
.disclosure-copy { min-width: 0; display: grid; gap: 2px; overflow-wrap: anywhere; }
.disclosure-copy small { color: var(--ui-text-muted); font-size: var(--ui-text-xs); }
.disclosure-chevron { color: var(--ui-text-muted); font-size: 1.5rem; line-height: 1; }
details[open] .disclosure-chevron { transform: rotate(90deg); }
.live-intent--active .disclosure-icon { background: var(--ui-success-soft); color: var(--ui-success); }
.disclosure-content { border-top: 1px solid var(--ui-border); padding: var(--ui-space-3); display: grid; gap: var(--ui-space-3); }
.disclosure-content p { margin: 0; color: var(--ui-text-muted); font-size: var(--ui-text-sm); }
.live-intent__form, .live-intent__fields { display: grid; gap: var(--ui-space-2); }
.live-intent__choices { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); border: 0; padding: 0; min-width: 0; margin: 0; }
.live-intent__choices legend { margin: 0 0 var(--ui-space-2); font-size: var(--ui-text-sm); }
.live-intent__choices label { min-height: 44px; display: flex; align-items: center; gap: var(--ui-space-2); padding-inline: var(--ui-space-3); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-pill); color: var(--ui-text); cursor: pointer; font-size: var(--ui-text-sm); }
.live-intent__choices label.active { background: var(--ui-primary-soft); border-color: var(--ui-primary); }
.live-intent__choices input { accent-color: var(--ui-primary); }
.live-intent__choices label:focus-within { outline: 2px solid var(--ui-focus); }
.live-intent__fields { grid-template-columns: minmax(0,1fr) auto; align-items: end; }
.live-intent__fields label { min-width: 0; display: grid; gap: var(--ui-space-1); font-size: var(--ui-text-sm); }
.live-intent__fields label:first-child { grid-column: 1 / -1; }
.live-intent__fields input, .live-intent__fields select, .invite-context select { min-width: 0; width: 100%; min-height: 44px; padding: var(--ui-space-2); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-md); background: var(--ui-surface); color: var(--ui-text); }
.notice { display: flex; align-items: center; flex-wrap: wrap; gap: var(--ui-space-2); padding: var(--ui-space-3); border: 1px solid var(--ui-border); border-radius: var(--ui-radius-md); background: var(--ui-success-soft); color: var(--ui-text); }
.notice--error { background: var(--ui-danger-soft); }
.people-results { min-width: 0; display: grid; gap: var(--ui-space-2); }
.result-count { justify-self: start; margin: 0; padding: 2px var(--ui-space-3); border-radius: var(--ui-radius-pill); background: var(--ui-surface); color: var(--ui-text-muted); font-size: var(--ui-text-sm); }
.people-grid { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: var(--ui-space-3); }
.person-card { display: grid; align-content: start; gap: var(--ui-space-2); padding: var(--ui-space-3); }
.person-card--live { border-color: color-mix(in srgb, var(--ui-success) 40%, var(--ui-border)); }
.person-card__identity { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: var(--ui-space-2); }
.person-link { min-width: 0; flex: 1 1 12rem; min-height: 48px; display: flex; align-items: center; gap: var(--ui-space-3); text-decoration: none; color: var(--ui-text); border-radius: var(--ui-radius-md); }
.person-link:hover .person-title strong { text-decoration: underline; }
.person-avatar { width: 3rem; height: 3rem; flex: 0 0 auto; display: grid; place-items: center; overflow: hidden; border-radius: 50%; background: var(--ui-primary-soft); color: var(--ui-primary); font-weight: 750; }
.person-avatar img { width: 100%; height: 100%; object-fit: cover; }
.person-title { min-width: 0; display: grid; gap: 2px; overflow-wrap: anywhere; line-height: 1.3; }
.person-title small { color: var(--ui-text-muted); font-size: var(--ui-text-xs); }
.intent-badge, .live-badge { max-width: 100%; padding: var(--ui-space-1) var(--ui-space-2); border-radius: var(--ui-radius-pill); background: var(--ui-surface-muted); color: var(--ui-text); font-size: var(--ui-text-xs); font-weight: 650; overflow-wrap: anywhere; }
.live-badge { background: var(--ui-success-soft); }
.live-note { margin: 0; padding: var(--ui-space-2); border-radius: var(--ui-radius-md); background: var(--ui-success-soft); color: var(--ui-text); font-size: var(--ui-text-sm); overflow-wrap: anywhere; }
.person-bio { margin: 0; color: var(--ui-text); font-size: var(--ui-text-sm); line-height: 1.45; overflow-wrap: anywhere; }
.person-location, .relationship-state { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); color: var(--ui-text-muted); font-size: var(--ui-text-xs); overflow-wrap: anywhere; }
.person-actions { display: flex; flex-wrap: wrap; gap: var(--ui-space-2); padding-top: var(--ui-space-2); border-top: 1px solid var(--ui-border); }
.person-actions .ui-button { flex: 0 1 auto; }
.icon-danger { width: 44px; min-width: 44px; min-height: 44px; padding: 0; color: var(--ui-text-muted); }
.icon-danger svg { width: 1.25rem; height: 1.25rem; }
.icon-danger:hover { color: var(--ui-text); background: var(--ui-danger-soft); border-color: var(--ui-danger); }
.state-block { min-height: 14rem; display: grid; place-items: center; align-content: center; gap: var(--ui-space-3); padding: var(--ui-space-4); color: var(--ui-text-muted); text-align: center; }
.state-block strong { color: var(--ui-text); font-size: var(--ui-text-lg); }
.state-block span { max-width: 36rem; }
.state-block--error { background: var(--ui-danger-soft); color: var(--ui-text); }
.state-block--inline { min-height: 0; text-align: left; justify-items: start; }
.empty-icon { width: 4rem; height: 4rem; display: grid; place-items: center; border-radius: 50%; background: var(--ui-primary-soft); color: var(--ui-primary); }
.empty-icon svg { width: 2rem; height: 2rem; }
.skeleton-card { min-height: 120px; grid-template-columns: auto minmax(0,1fr); align-items: center; }
.skeleton-avatar { width: 3rem; height: 3rem; border-radius: 50%; }
.skeleton-copy { display: grid; gap: var(--ui-space-2); }
.skeleton-copy span { height: .85rem; border-radius: var(--ui-radius-pill); }
.skeleton-copy span:first-child { width: 60%; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.load-more { justify-self: center; }
@media (max-width: 820px) {
    .people-hero { padding: var(--ui-space-3); gap: var(--ui-space-2); }
    .people-links { width: 100%; }
    .people-links .ui-button { flex: 1 1 auto; }
    .people-grid { grid-template-columns: minmax(0,1fr); }
    .person-card__identity { align-items: start; }
    .person-link { flex-basis: 100%; }
    .intent-badge, .live-badge { margin-left: calc(3rem + var(--ui-space-3)); }
    .person-actions { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1.45fr) 44px; align-items: stretch; }
    .person-actions .ui-button { width: 100%; min-width: 0; padding-inline: var(--ui-space-1); overflow-wrap: anywhere; line-height: 1.25; }
    .person-actions .icon-danger { grid-row: 1; grid-column: 3; width: 44px; padding: 0; }
    .person-actions .invite-action { grid-column: 1 / -1; grid-row: 2; }
    .disclosure-summary { min-height: 48px; padding-block: 6px; }
    .disclosure-summary .disclosure-icon { width: 2.25rem; height: 2.25rem; }
}
@media (prefers-reduced-motion: reduce) { .skeleton-grid .ui-skeleton::after { animation: none; } }
</style>
