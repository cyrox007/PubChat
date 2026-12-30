<template>
	<section class="dashboard">
		<header class="dashboard-header">
			<div><p class="eyebrow">Обзор платформы</p><h1>Административная консоль</h1><p>Сводка аккаунтов и исторических профилей. Онлайн и популярность комнат относятся только к текущему процессу сервера.</p></div>
			<button class="ui-button ui-button--secondary refresh-button" :disabled="loading" aria-label="Обновить статистику" @click="loadStats"><i class="fas fa-sync-alt" :class="{ spinning: loading }" aria-hidden="true"></i><span>Обновить</span></button>
		</header>

		<div v-if="error" class="dashboard-state ui-surface"><i class="fas fa-exclamation-circle"></i><div><strong>Статистика недоступна</strong><span>{{ error }}</span></div><button class="ui-button ui-button--secondary" @click="loadStats">Повторить</button></div>

		<template v-else>
			<div class="stats-grid">
				<StatCard title="Всего аккаунтов" :value="stats.total_accounts ?? '—'" icon="users" color="blue" />
				<StatCard title="Онлайн (этот процесс)" :value="stats.online_scope === 'current_process' ? stats.online_users : '—'" icon="user-check" color="green" />
				<StatCard title="Действующих комнат" :value="stats.active_rooms" icon="comments" color="purple" />
				<StatCard title="Новых аккаунтов сегодня (UTC)" :value="stats.new_accounts_today ?? '—'" icon="user-plus" color="orange" />
			</div>

			<div class="charts-grid">
				<ChartContainer title="Пол (исторические профили)"><GenderChart :data="stats.gender_data" /></ChartContainer>
				<ChartContainer title="География (исторические профили)"><GeoChart :data="stats.geo_data" /></ChartContainer>
				<ChartContainer title="Действующие legacy-записи устройств"><DevicesChart :data="stats.devices_data" /></ChartContainer>
				<ChartContainer title="Последняя активность исторических профилей (24 ч, UTC)"><ActivityChart :data="stats.activity_data" /></ChartContainer>
			</div>

			<div class="tables-section">
				<PopularRoomsTable v-if="stats.popular_rooms_scope === 'current_process'" :rooms="stats.popular_rooms" />
				<div v-else class="dashboard-state ui-surface">Область статистики комнат неизвестна.</div>
				<RecentRegistrationsTable :users="stats.recent_users" />
			</div>
		</template>
	</section>
</template>

<script setup>
import { onMounted, ref } from 'vue';
import StatCard from '@/components/AdminComponents/Cards/StatCard.vue';
import ChartContainer from '@/components/AdminComponents/ChartContainer.vue';
import GenderChart from '@/components/AdminComponents/Charts/GenderChart.vue';
import GeoChart from '@/components/AdminComponents/Charts/GeoChart.vue';
import DevicesChart from '@/components/AdminComponents/Charts/DevicesChart.vue';
import ActivityChart from '@/components/AdminComponents/Charts/ActivityChart.vue';
import PopularRoomsTable from '@/components/AdminComponents/Tables/PopularRoomsTable.vue';
import RecentRegistrationsTable from '@/components/AdminComponents/Tables/RecentRegistrationsTable.vue';
import AdminService from '@/API/Admin/AdminService';

const emptyStats = () => ({ total_users: 0, total_accounts: null, new_accounts_today: null, online_scope: null, popular_rooms_scope: null, online_users: 0, active_rooms: 0, new_today: 0, gender_data: [], geo_data: [], devices_data: { browsers: [], os: [], device_types: [], brands: [], active_now: 0 }, activity_data: [], popular_rooms: [], recent_users: [] });
const stats = ref(emptyStats());
const loading = ref(false);
const error = ref('');
const loadStats = async () => { loading.value = true; error.value = ''; try { const response = await AdminService.getDashboardStats(); stats.value = { ...emptyStats(), ...(response.data?.stats || {}) }; } catch (e) { error.value = e?.response?.data?.message || 'Не удалось получить данные панели.'; } finally { loading.value = false; } };
onMounted(loadStats);
</script>

<style scoped>
.dashboard{width:min(100%,1500px);margin:0 auto}.dashboard-header{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--ui-space-4);margin-bottom:var(--ui-space-5)}.dashboard-header h1{margin:0;font-size:clamp(1.55rem,3vw,2rem);line-height:1.15}.dashboard-header p:not(.eyebrow){margin:var(--ui-space-2) 0 0;color:var(--ui-text-muted)}.eyebrow{margin:0 0 var(--ui-space-1);color:var(--ui-primary);font-size:var(--ui-text-xs);font-weight:800;text-transform:uppercase;letter-spacing:.08em}.stats-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--ui-space-3);margin-bottom:var(--ui-space-4)}.charts-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-4);margin-bottom:var(--ui-space-4)}.charts-grid>*{min-width:0}.tables-section{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-4)}.tables-section>*{min-width:0}.dashboard-state{min-height:180px;display:flex;align-items:center;justify-content:center;gap:var(--ui-space-3);padding:var(--ui-space-5);color:var(--ui-danger)}.dashboard-state div strong,.dashboard-state div span{display:block}.spinning{animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
@media(max-width:1100px){.stats-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.charts-grid{grid-template-columns:1fr}.tables-section{grid-template-columns:1fr}}
@media(max-width:600px){.dashboard-header{align-items:flex-start;gap:var(--ui-space-2);margin-bottom:var(--ui-space-3)}.dashboard-header>div{min-width:0}.dashboard-header h1{font-size:clamp(1.45rem,7vw,1.8rem)}.dashboard-header p:not(.eyebrow){margin-top:var(--ui-space-1);font-size:var(--ui-text-sm);line-height:1.45}.refresh-button span{display:none}.refresh-button{width:42px;height:42px;min-width:42px;padding:0;display:grid;place-items:center;border-radius:var(--ui-radius-md)}.stats-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-2);margin-bottom:var(--ui-space-3)}.charts-grid,.tables-section{gap:var(--ui-space-2);margin-bottom:var(--ui-space-3)}.dashboard-state{min-height:140px;flex-direction:column;text-align:center;padding:var(--ui-space-4)}}
@media(max-width:350px){.stats-grid{grid-template-columns:1fr}}
</style>
