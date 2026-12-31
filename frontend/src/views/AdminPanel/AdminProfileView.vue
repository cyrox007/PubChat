<template>
	<section class="profile-page">
		<header class="page-header">
			<button class="back-button" @click="router.back()"><i class="fas fa-arrow-left"></i></button>
			<div class="identity"><div class="avatar">{{ initials }}</div><div><p class="eyebrow">Карточка пользователя</p><h1>{{ profile.persona?.display_name || profile.username || 'Пользователь' }}</h1><p>{{ profile.email || profile.uid }}</p></div></div>
			<button class="ui-button ui-button--secondary" :disabled="loading" @click="loadAll"><i class="fas fa-sync-alt" :class="{ spinning: loading }"></i><span>Обновить</span></button>
		</header>

		<div v-if="error" class="error-box ui-surface"><i class="fas fa-exclamation-circle"></i><span>{{ error }}</span><button class="ui-button ui-button--secondary" @click="loadAll">Повторить</button></div>
		<div v-else-if="loading && !profile.uid" class="loading-box"><i class="fas fa-circle-notch spinning"></i> Загружаем данные…</div>

		<template v-else>
			<div class="status-row">
				<span class="badge" :class="profile.is_active ? 'success' : 'danger'">{{ profile.account_access ? 'Заблокирован' : profile.is_active ? 'Активен' : 'Отключён' }}</span>
				<span class="badge role">{{ roleName(profile.global_role) }}</span>
				<span class="badge" :class="profile.is_verified ? 'success' : 'muted'">{{ profile.is_verified ? 'Email подтверждён' : 'Email не подтверждён' }}</span>
				<span v-if="profile.account" class="badge muted">Trust: {{ profile.account.trust_level || 'new' }}</span>
			</div>

			<div class="stats-grid">
				<div v-for="item in statCards" :key="item.label" class="stat-card ui-surface"><span>{{ item.label }}</span><strong>{{ item.value }}</strong></div>
			</div>

			<div class="content-grid">
				<section class="panel ui-surface">
					<div class="panel-title"><div><h2>Профиль и доступ</h2><p>Основные данные и административные параметры.</p></div><button v-if="!editing && profile.can_manage && profile.persona" class="ui-button ui-button--secondary" @click="beginEdit"><i class="fas fa-pen"></i> Редактировать</button></div>
					<form v-if="editing" class="edit-grid" @submit.prevent="saveProfile">
						<label class="wide">Отображаемое имя<input v-model.trim="draft.display_name" class="ui-input" maxlength="80" required></label>
						<label>Страна<input v-model.trim="draft.country" class="ui-input" maxlength="100"></label><label>Город<input v-model.trim="draft.city" class="ui-input" maxlength="100"></label>
						<label class="wide">Биография<textarea v-model.trim="draft.bio" class="ui-input" maxlength="500"></textarea></label>
						<p class="wide">Изменяется основной публичный образ. Логин, контакты, пароль и права доступа не изменяются.</p>
						<div class="form-actions wide"><button class="ui-button" :disabled="saving || !draft.display_name?.trim()" type="submit">Сохранить</button><button class="ui-button ui-button--secondary" type="button" @click="editing=false">Отмена</button></div>
					</form>
					<dl v-else class="details"><Info label="UUID" :value="profile.uid" mono/><Info label="Account UUID" :value="profile.account?.uid" mono/><Info label="Основной образ" :value="profile.persona?.display_name"/><Info label="Публичный адрес" :value="profile.persona?.handle"/><Info label="Биография" :value="profile.persona?.bio"/><Info label="Телефон" :value="profile.phone"/><Info label="Имя" :value="fullName"/><Info label="Локация" :value="location"/><Info label="Пол" :value="profile.gender"/><Info label="Профессия" :value="profile.career"/><Info label="Регистрация" :value="formatDateTime(profile.created_at)"/><Info label="Последняя активность" :value="formatDateTime(profile.last_online)"/><Info label="Social intent" :value="profile.persona?.social_intent"/><Info label="Account status" :value="profile.account?.status"/></dl>
				</section>

				<section class="panel ui-surface">
					<div class="panel-title"><div><h2>Доступ к PubChat</h2><p>Блокировка всего аккаунта, а не только отдельного чата или образа.</p></div></div>
					<p v-if="restrictionError" role="alert" class="error-box">{{ restrictionError }}</p>
					<p v-if="profile.account_access" class="badge danger">Доступ ограничен</p>
					<p v-else-if="!profile.is_active">Аккаунт недоступен. Причина может относиться к старой учётной записи.</p>
					<p v-else>Аккаунт активен.</p>
					<form v-if="canBlock && !profile.account_access" class="penalty-form" @submit.prevent="blockAccount">
						<label>Срок<select v-model="blockDuration" class="ui-input"><option value="60">1 час</option><option value="1440">1 день</option><option value="10080">7 дней</option><option value="43200">30 дней</option><option v-if="restrictionPermissions.permanent" value="permanent">Бессрочно</option></select></label>
						<label class="wide">Причина блокировки<textarea v-model.trim="blockReason" class="ui-input" maxlength="1000" required placeholder="Пользователь увидит эту причину"></textarea></label>
						<button class="danger-button block-account-button wide" type="submit" :disabled="restrictionSaving || blockReason.length < 3">Заблокировать аккаунт</button>
					</form>
					<div v-if="activeAccountRestrictions.length" class="records">
						<article v-for="item in activeAccountRestrictions" :key="item.uid" class="record"><div><strong>{{ item.public_explanation }}</strong><small>До: {{ item.expires_at ? formatDateTime(item.expires_at) : 'бессрочно' }}</small>
							<form v-if="canRevoke(item)" class="penalty-form" @submit.prevent="unblockAccount(item)">
								<label class="wide">Причина снятия блокировки<textarea v-model.trim="unblockReason" class="ui-input" maxlength="1000" required></textarea></label>
								<button class="ui-button wide" type="submit" :disabled="restrictionSaving || unblockReason.length < 3">Снять блокировку</button>
							</form></div></article>
					</div>
					<p v-if="!profile.can_manage">Недостаточно полномочий для изменения этого аккаунта.</p>
					<p>Блокировка обратима. Удаление аккаунта и его данных не выполняется из этой карточки.</p>
				</section>
			</div>

			<section class="panel ui-surface section-block">
				<div class="panel-title"><div><h2>Прежние ограничения</h2><p>{{ penalties.length ? `Записей: ${penalties.length}` : 'Записей нет' }}</p></div></div>
				<div v-if="penalties.length" class="records"><article v-for="penalty in penalties" :key="penalty.id" class="record"><div><strong>{{ penalty.type }}</strong><span>{{ penalty.reason || 'Без причины' }}</span><small>{{ formatDateTime(penalty.issued_at) }} → {{ formatDateTime(penalty.expires_at) }}</small></div></article></div>
				<div v-else class="empty">Наказаний за доступный период нет.</div>
			</section>

			<section class="panel ui-surface section-block">
				<div class="panel-title"><div><h2>Созданные комнаты</h2><p>{{ rooms.length ? `Комнат: ${rooms.length}` : 'Комнат нет' }}</p></div></div>
				<div v-if="rooms.length" class="room-grid"><article v-for="room in rooms" :key="room.uid || room.id" class="room-card"><strong>{{ room.name }}</strong><p>{{ room.description || 'Без описания' }}</p><span>{{ [room.city, room.region, room.country].filter(Boolean).join(', ') || 'Локация не указана' }}</span></article></div>
				<div v-else class="empty">Пользователь не создавал комнаты.</div>
			</section>
		</template>
	</section>
</template>

<script setup>
import { computed, defineComponent, h, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import ProfileService from '@/API/Admin/ProfileService';
import ModerationService from '@/API/ModerationService';

const Info = defineComponent({ props: { label: String, value: [String, Number], mono: Boolean }, setup(props) { return () => h('div', { class: 'detail-item' }, [h('dt', props.label), h('dd', { class: props.mono ? 'mono' : '' }, props.value || '—')]); } });
const route = useRoute(), router = useRouter();
const profile = ref({}), rooms = ref([]), penalties = ref([]), loading = ref(false), saving = ref(false), error = ref(''), editing = ref(false), draft = ref({});
const restrictionPermissions = ref({}), restrictionCapabilities = ref([]), activeAccountRestrictions = ref([]);
const restrictionError = ref(''), restrictionSaving = ref(false), blockReason = ref(''), unblockReason = ref(''), blockDuration = ref('1440');
const canBlock = computed(() => profile.value.can_manage && profile.value.account?.status === 'active' && restrictionPermissions.value.account_access && restrictionCapabilities.value.includes('account.access'));
const canRevoke = item => profile.value.can_manage && restrictionPermissions.value.account_access && restrictionPermissions.value.revoke && (item.expires_at || restrictionPermissions.value.permanent);
let generation = 0;
const initials = computed(() => (profile.value.username || profile.value.email || '?').slice(0, 2).toUpperCase());
const fullName = computed(() => [profile.value.first_name, profile.value.last_name].filter(Boolean).join(' ') || '—');
const location = computed(() => [profile.value.persona?.city, profile.value.persona?.country].filter(Boolean).join(', ') || '—');
const statCards = computed(() => [{ label: 'Сообщения', value: profile.value.stats?.messages ?? 0 }, { label: 'Личные сообщения', value: profile.value.stats?.dm_sent ?? 0 }, { label: 'Создано комнат', value: profile.value.stats?.rooms_owned ?? 0 }, { label: 'Участие в комнатах', value: profile.value.stats?.rooms_joined ?? 0 }, { label: 'Наказания', value: profile.value.stats?.penalties ?? penalties.value.length }]);
const roleName = (role) => ({ user: 'Пользователь', moderator: 'Модератор', senior_moderator: 'Ст. модератор', admin: 'Администратор', superadmin: 'Супер-админ' }[role] || role || 'Пользователь');
const formatDateTime = (v) => v ? new Date(v).toLocaleString('ru-RU') : '—';
const errorText = (e, fallback) => e?.response?.data?.message || ({ moderation_authority_insufficient: 'Недостаточно полномочий для этого действия.', moderation_self_action_forbidden: 'Нельзя применить действие к собственному аккаунту.', restriction_issue_permission_required: 'Нет права блокировать аккаунты.', revoke_account_access_permission_required: 'Нет права снимать блокировку.' }[e?.response?.data?.detail?.error_type]) || fallback;
const loadAll = async () => {
	const current = ++generation, targetUid = route.params.uid;
	loading.value = true; error.value = ''; restrictionError.value = '';
	restrictionPermissions.value = {}; restrictionCapabilities.value = []; activeAccountRestrictions.value = [];
	try {
		const overview = await ProfileService.getUserOverview(targetUid);
		if (current !== generation) return;
		profile.value = overview.data.user || {};
		const [roomResponse, penaltyResponse] = await Promise.all([ProfileService.getUserRooms(profile.value.uid), ProfileService.getUserPenalties(profile.value.uid)]);
		if (current !== generation) return;
		rooms.value = roomResponse.data.rooms || []; penalties.value = penaltyResponse.data.penalties || [];
		if (profile.value.account?.uid) {
			try {
				const [capabilities, restrictions] = await Promise.all([ModerationService.restrictionCapabilities(), ModerationService.targetRestrictions(profile.value.account.uid, { include_inactive: false, limit: 250 })]);
				if (current !== generation) return;
				restrictionPermissions.value = capabilities.data.permissions || {};
				restrictionCapabilities.value = capabilities.data.capabilities || [];
				activeAccountRestrictions.value = (restrictions.data.restrictions || []).filter(item => item.capability === 'account.access' && item.status === 'active' && item.target_account_uid === profile.value.account.uid);
			} catch (e) { if (current === generation) restrictionError.value = errorText(e, 'Не удалось получить полномочия или ограничения аккаунта.'); }
		}
	} catch (e) { if (current === generation) error.value = errorText(e, 'Не удалось загрузить карточку пользователя.'); }
	finally { if (current === generation) loading.value = false; }
};
const beginEdit = () => { const persona = profile.value.persona; if (!profile.value.can_manage || !persona) return; draft.value = { display_name: persona.display_name || '', country: persona.country || '', city: persona.city || '', bio: persona.bio || '' }; editing.value = true; };
const saveProfile = async () => {
	if (saving.value || !profile.value.can_manage) return;
	const uid = route.params.uid; saving.value = true;
	try { await ProfileService.updateAdminProfile(uid, draft.value); if (uid === route.params.uid) { editing.value = false; await loadAll(); } }
	catch (e) { if (uid === route.params.uid) error.value = errorText(e, 'Не удалось сохранить изменения.'); }
	finally { saving.value = false; }
};
const blockAccount = async () => {
	if (!canBlock.value || profile.value.account_access || restrictionSaving.value || blockReason.value.length < 3) return;
	const permanent = blockDuration.value === 'permanent'; if (permanent && !restrictionPermissions.value.permanent) return;
	const target = profile.value.account.uid, routeUid = route.params.uid;
	if (!window.confirm(`Заблокировать весь аккаунт ${profile.value.persona?.display_name || profile.value.username}? Все активные сеансы будут отозваны. Пользователь сможет увидеть причину и подать жалобу.`)) return;
	restrictionSaving.value = true; restrictionError.value = '';
	try { await ModerationService.createRestriction({ target_account_uid: target, capability: 'account.access', scope_type: 'platform', reason_code: 'admin_action', public_explanation: blockReason.value, duration_minutes: permanent ? null : Number(blockDuration.value) }); if (routeUid === route.params.uid) { blockReason.value = ''; await loadAll(); } }
	catch (e) { if (routeUid === route.params.uid) restrictionError.value = errorText(e, 'Не удалось заблокировать аккаунт.'); }
	finally { restrictionSaving.value = false; }
};
const unblockAccount = async item => {
	if (!canRevoke(item) || item.target_account_uid !== profile.value.account?.uid || restrictionSaving.value || unblockReason.value.length < 3) return;
	const routeUid = route.params.uid;
	if (!window.confirm('Снять это ограничение аккаунта? Другие действующие ограничения останутся в силе.')) return;
	restrictionSaving.value = true; restrictionError.value = '';
	try { await ModerationService.revokeRestriction(item.uid, unblockReason.value); if (routeUid === route.params.uid) { unblockReason.value = ''; await loadAll(); } }
	catch (e) { if (routeUid === route.params.uid) restrictionError.value = errorText(e, 'Не удалось снять блокировку.'); }
	finally { restrictionSaving.value = false; }
};
watch(() => route.params.uid, () => { profile.value = {}; rooms.value = []; penalties.value = []; editing.value = false; blockReason.value = ''; unblockReason.value = ''; loadAll(); }, { immediate: true });
</script>

<style scoped>
.profile-page{width:min(100%,1400px);margin:0 auto}.page-header{display:flex;align-items:center;gap:var(--ui-space-3);margin-bottom:var(--ui-space-4)}.page-header>.ui-button{margin-left:auto}.back-button{flex:0 0 42px;width:42px;height:42px;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface);color:var(--ui-text)}.identity{display:flex;align-items:center;gap:var(--ui-space-3);min-width:0}.avatar{flex:0 0 52px;width:52px;height:52px;display:grid;place-items:center;border-radius:50%;background:var(--ui-primary-soft);color:var(--ui-primary);font-weight:850}.identity h1{margin:0;font-size:clamp(1.35rem,3vw,1.9rem)}.identity p{margin:2px 0 0;color:var(--ui-text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.identity .eyebrow{color:var(--ui-primary);font-size:var(--ui-text-xs);font-weight:800;text-transform:uppercase;letter-spacing:.07em}.status-row{display:flex;flex-wrap:wrap;gap:var(--ui-space-2);margin-bottom:var(--ui-space-4)}.badge{padding:5px 10px;border-radius:var(--ui-radius-pill);font-size:var(--ui-text-xs);font-weight:750}.success{background:var(--ui-success-soft);color:var(--ui-success)}.danger{background:var(--ui-danger-soft);color:var(--ui-danger)}.role{background:var(--ui-primary-soft);color:var(--ui-primary)}.muted{background:var(--ui-surface-muted);color:var(--ui-text-muted)}.stats-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:var(--ui-space-2);margin-bottom:var(--ui-space-4)}.stat-card{padding:var(--ui-space-3)}.stat-card span,.stat-card strong{display:block}.stat-card span{color:var(--ui-text-muted);font-size:var(--ui-text-xs)}.stat-card strong{margin-top:var(--ui-space-1);font-size:1.45rem}.content-grid{display:grid;grid-template-columns:minmax(0,2fr) minmax(280px,.85fr);gap:var(--ui-space-4)}.panel{padding:var(--ui-space-4);min-width:0}.panel-title{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--ui-space-3);margin-bottom:var(--ui-space-4)}.panel-title h2{margin:0;font-size:var(--ui-text-lg)}.panel-title p{margin:4px 0 0;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}.details{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1px;margin:0;background:var(--ui-border);border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);overflow:hidden}.details :deep(.detail-item){min-width:0;padding:var(--ui-space-3);background:var(--ui-surface)}.details :deep(dt){color:var(--ui-text-muted);font-size:var(--ui-text-xs)}.details :deep(dd){margin:4px 0 0;overflow-wrap:anywhere}.details :deep(.mono){font-family:var(--ui-font-mono);font-size:var(--ui-text-xs)}.edit-grid,.penalty-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-3)}.edit-grid label,.penalty-form label{font-size:var(--ui-text-xs);font-weight:700;color:var(--ui-text-muted)}.edit-grid .ui-input,.penalty-form .ui-input{margin-top:var(--ui-space-1)}.wide{grid-column:1/-1}.toggle-row{display:flex;flex-wrap:wrap;gap:var(--ui-space-4);color:var(--ui-text);font-size:var(--ui-text-sm)}.form-actions{display:flex;gap:var(--ui-space-2)}.section-block{margin-top:var(--ui-space-4)}.records{display:grid;gap:var(--ui-space-2)}.record{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-3);padding:var(--ui-space-3);border:1px solid var(--ui-border);border-radius:var(--ui-radius-md)}.record strong,.record span,.record small{display:block}.record span{margin-top:3px}.record small{margin-top:4px;color:var(--ui-text-muted)}.danger-button{display:flex;align-items:center;gap:var(--ui-space-2);min-height:38px;padding:0 var(--ui-space-3);border:1px solid var(--ui-danger);border-radius:var(--ui-radius-md);background:transparent;color:var(--ui-danger)}.room-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--ui-space-2)}.room-card{padding:var(--ui-space-3);border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface-soft)}.room-card p{margin:var(--ui-space-2) 0;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}.room-card span{font-size:var(--ui-text-xs);color:var(--ui-text-muted)}.empty,.loading-box,.error-box{padding:var(--ui-space-5);color:var(--ui-text-muted);text-align:center}.error-box{display:flex;align-items:center;justify-content:center;gap:var(--ui-space-3);color:var(--ui-danger)}.spinning{animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
@media(max-width:1050px){.stats-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.content-grid{grid-template-columns:1fr}.room-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:650px){.page-header>.ui-button span{display:none}.page-header>.ui-button{width:44px;padding:0}.avatar{display:none}.stats-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.panel{padding:var(--ui-space-3)}.details,.edit-grid,.penalty-form{grid-template-columns:1fr}.wide{grid-column:auto}.room-grid{grid-template-columns:1fr}.record{align-items:flex-start}.danger-button span{display:none}.danger-button{width:38px;padding:0;justify-content:center}.panel-title{align-items:center}.panel-title>.ui-button{padding-inline:var(--ui-space-3)}.error-box{flex-direction:column}}
@media(max-width:390px){.stats-grid{grid-template-columns:1fr}.status-row{gap:var(--ui-space-1)}}

.block-account-button{width:100%;justify-content:center;min-height:44px;padding:.5rem .75rem}.block-account-button:disabled{opacity:.5;cursor:default}.records .record > div{width:100%;min-width:0}.records .record form{margin-top:.75rem}
</style>
