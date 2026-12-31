<template>
  <section class="operations-view">
    <header class="operations-header">
      <div>
        <p class="eyebrow">Наблюдаемость</p>
        <h1>Операции</h1>
        <p>Состояние HTTP API, PostgreSQL, realtime Redis и внешней доставки уведомлений.</p>
      </div>
      <button class="ui-button ui-button--secondary" type="button" aria-label="Обновить все метрики" :disabled="loading" @click="loadMetrics">
        <i class="fas fa-sync-alt" :class="{ spinning: loading }" aria-hidden="true"></i>
        <span>Обновить</span>
      </button>
    </header>

    <div class="operations-grid">
      <article v-for="section in sections" :key="section.key" class="ui-surface metric-card"
        :class="{ 'metric-card--warning': section.warning }"
        :aria-labelledby="'operations-' + section.key" :aria-busy="state[section.key].loading">
        <header>
          <span class="metric-icon"><i :class="section.icon" aria-hidden="true"></i></span>
          <div><h2 :id="'operations-' + section.key">{{ section.title }}</h2><p>{{ section.description }}</p></div>
        </header>
        <p v-if="state[section.key].loading" role="status" class="metric-empty">
          {{ state[section.key].data ? 'Обновляем метрики…' : 'Загружаем метрики…' }}
        </p>
        <div v-if="state[section.key].error" class="operations-error" role="alert">
          <div><strong>Не удалось получить метрики</strong><span>{{ state[section.key].error }}</span></div>
          <button class="ui-button ui-button--secondary" type="button" :aria-label="'Повторить: ' + section.title"
            :disabled="state[section.key].loading" @click="loadSection(section.key)">Повторить</button>
        </div>
        <template v-else-if="state[section.key].data">
          <div v-for="group in section.groups" :key="group.key" class="metric-group">
            <h3 v-if="group.title">{{ group.title }}</h3>
            <dl class="metric-list">
              <div v-for="row in group.rows" :key="row.label">
                <dt>{{ row.label }}</dt><dd>{{ row.value }}</dd>
              </div>
            </dl>
          </div>
          <ul v-if="section.reasons.length" class="metric-reasons" aria-label="Причины предупреждений">
            <li v-for="reason in section.reasons" :key="reason">{{ reason }}</li>
          </ul>
        </template>
        <p v-else-if="!state[section.key].loading" class="metric-empty">Метрики пока не получены.</p>
      </article>
    </div>
  </section>
</template>

<script setup>
import { computed, onMounted, reactive } from 'vue';
import AdminService from '@/API/Admin/AdminService';

const loaders = {
  http: () => AdminService.getHttpMetrics(),
  postgres: () => AdminService.getPostgresPoolMetrics(),
  realtime: () => AdminService.getRealtimeRedisMetrics(),
  delivery: () => AdminService.getExternalDeliveryMetrics(24),
};
const empty = () => ({ data: null, loading: false, error: '' });
const state = reactive({ http: empty(), postgres: empty(), realtime: empty(), delivery: empty() });
const loading = computed(() => Object.values(state).some(section => section.loading));

const formatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 });
const isNumber = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const number = (value, unit = '') => isNumber(value) ? formatter.format(value) + unit : '—';
// All three API percent fields are already expressed in percentage points.
const percent = value => number(value, '%');
const seconds = value => number(value, ' с');
const milliseconds = value => number(value, ' мс');
const yesNo = value => typeof value === 'boolean' ? (value ? 'Да' : 'Нет') : '—';
const health = value => typeof value === 'boolean' ? (value ? 'Исправно' : 'Требует внимания') : '—';
const row = (label, value) => ({ label, value });
const group = (key, rows, title = '') => ({ key, rows, title });
const scope = value => value === 'current_process' ? 'Текущий процесс' : '—';

const names = { email: 'Email', web_push: 'Web Push', native_push: 'Native Push' };
const reasonLabels = {
  'postgres.pool_near_capacity': 'Пул PostgreSQL близок к лимиту.',
  'redis.not_connected': 'Realtime Redis не подключён.',
  'redis.pool_near_capacity': 'Пул Redis близок к лимиту.',
};
for (const [channel, label] of Object.entries(names)) {
  reasonLabels[channel + '.due_backlog_age_exceeded'] = label + ': просрочено ожидание доставки.';
  reasonLabels[channel + '.expired_processing_claims'] = label + ': есть зависшие задания.';
}
const reasons = value => {
  const values = Array.isArray(value?.attention_reasons) ? value.attention_reasons : [];
  const labels = values.filter(key => typeof key === 'string' && Object.hasOwn(reasonLabels, key)).map(key => reasonLabels[key]);
  if (values.length > labels.length) labels.push('Сервер сообщил о других причинах предупреждения.');
  return [...new Set(labels)];
};

const httpGroups = value => {
  const sample = value?.sample || {};
  const latency = sample.latency_ms || {};
  const statuses = sample.status_classes || {};
  return [group('http', [
    row('Статус', value?.health_evaluable === false ? 'Собираем выборку' : value?.health_evaluable === true ? health(value?.healthy) : '—'),
    row('Область', scope(value?.scope)),
    row('С запуска процесса', seconds(value?.uptime_seconds)),
    row('HTTP запросов с запуска', number(value?.total_requests_since_process_start)),
    row('HTTP сейчас', number(value?.in_flight_requests)),
    row('Пиковый HTTP concurrency', number(value?.peak_in_flight_requests)),
    row('Выборка', isNumber(sample.requests) && isNumber(sample.capacity) ? number(sample.requests) + ' / ' + number(sample.capacity) : '—'),
    row('5xx в выборке', percent(sample.error_5xx_percent)),
    row('Latency p50', milliseconds(latency.p50)),
    row('Latency p95', milliseconds(latency.p95)),
    row('Latency p99', milliseconds(latency.p99)),
    row('Latency max', milliseconds(latency.max)),
    row('2xx / 4xx / 5xx', [statuses['2xx'], statuses['4xx'], statuses['5xx']].map(v => number(v)).join(' / ')),
    row('Порог 5xx', percent(value?.thresholds?.alert_5xx_percent)),
    row('Порог p95', milliseconds(value?.thresholds?.alert_p95_ms)),
  ])];
};
const postgresGroups = value => {
  const pool = value?.pool || {};
  return [group('postgres', [
    row('Статус', health(value?.healthy)), row('Область', scope(pool.scope)),
    row('Размер пула', number(pool.pool_size)), row('Макс. overflow', number(pool.max_overflow)),
    row('Лимит соединений', number(pool.max_connections)), row('Занято соединений', number(pool.checked_out_connections)),
    row('Свободно соединений', number(pool.checked_in_connections)), row('Текущий overflow', number(pool.current_overflow_connections)),
    row('Запас соединений', number(pool.headroom_connections)), row('Загрузка пула', percent(pool.utilization_percent)),
    row('Близко к лимиту', yesNo(pool.near_capacity)),
    row('Порог загрузки', percent(value?.thresholds?.alert_utilization_percent)),
    row('Мин. запас соединений', number(value?.thresholds?.min_headroom_connections)),
  ])];
};
const realtimeGroups = value => {
  const pool = value?.pool || {};
  const mode = ['direct', 'sentinel'].includes(pool.mode) ? pool.mode : '—';
  return [group('realtime', [
    row('Статус', health(value?.healthy)), row('Подключён', yesNo(pool.connected)), row('Топология', mode),
    row('Лимит соединений', number(pool.max_connections)), row('Занято соединений', number(pool.in_use_connections)),
    row('Свободно соединений', number(pool.available_connections)), row('Создано соединений', number(pool.created_connections)),
    row('Запас соединений', number(pool.headroom_connections)), row('Загрузка пула', percent(pool.utilization_percent)),
    row('Близко к лимиту', yesNo(pool.near_capacity)),
    row('Порог загрузки', percent(value?.thresholds?.alert_utilization_percent)),
    row('Мин. запас соединений', number(value?.thresholds?.min_headroom_connections)),
  ])];
};
const deliveryGroups = value => [
  group('summary', [
    row('Статус', health(value?.healthy)),
    row('Окно статистики', number(value?.window_hours, ' ч')),
    row('Web Push подписок', number(value?.web_push_subscription_count)),
    row('Активных native-устройств', number(value?.native_push_active_device_count)),
  ]),
  ...Object.entries(names).map(([key, title]) => {
    const channel = value?.channels?.[key] || {};
    return group(key, [
      row('В очереди сейчас', number(channel.pending_count)),
      row('Готовы к отправке сейчас', number(channel.due_count)),
      row('Возраст старейшего готового задания', seconds(channel.oldest_due_age_seconds)),
      row('Порог задержки', seconds(channel.backlog_alert_seconds)),
      row('Очередь просрочена', yesNo(channel.backlog_stale)),
      row('Обрабатываются сейчас', number(channel.processing_count)),
      row('Зависшие задания сейчас', number(channel.expired_claim_count)),
      row('Повторные попытки за окно', number(channel.retry_pressure_count)),
      row('Доставлено за окно', number(channel.delivered_count)),
      row('Не доставлено за окно', number(channel.failed_count)),
    ], title);
  }),
];

const sections = computed(() => [
  { key: 'http', title: 'HTTP API', description: 'Задержки и статусы HTTP в текущем процессе, не сумма по всем worker.', icon: 'fas fa-gauge-high', groups: httpGroups(state.http.data), warning: state.http.data?.health_evaluable === true && state.http.data?.healthy === false, reasons: [] },
  { key: 'postgres', title: 'PostgreSQL', description: 'Пул соединений текущего процесса, не глобальная загрузка БД.', icon: 'fas fa-database', groups: postgresGroups(state.postgres.data), warning: state.postgres.data?.healthy === false, reasons: reasons(state.postgres.data) },
  { key: 'realtime', title: 'Realtime Redis', description: 'Пул Redis текущего процесса, не общая загрузка Redis.', icon: 'fas fa-bolt', groups: realtimeGroups(state.realtime.data), warning: state.realtime.data?.healthy === false, reasons: reasons(state.realtime.data) },
  { key: 'delivery', title: 'Внешняя доставка', description: 'Текущая очередь и статистика доставки по каналам за указанное окно.', icon: 'fas fa-paper-plane', groups: deliveryGroups(state.delivery.data), warning: state.delivery.data?.healthy === false, reasons: reasons(state.delivery.data) },
]);

const loadSection = async key => {
  const section = state[key];
  if (section.loading) return;
  section.loading = true;
  section.error = '';
  try {
    const response = await loaders[key]();
    const metrics = response.data?.metrics;
    if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics) || typeof metrics.healthy !== 'boolean') {
      throw new Error('invalid metrics envelope');
    }
    section.data = metrics;
  } catch (error) {
    // Do not display stale values as current or echo arbitrary backend errors.
    section.data = null;
    section.error = error?.response?.status === 403 ? 'Недостаточно прав администратора.' : 'Проверьте соединение и повторите.';
  } finally {
    section.loading = false;
  }
};
const loadMetrics = () => Promise.all(Object.keys(loaders).map(loadSection));
onMounted(loadMetrics);
</script>

<style scoped>
.operations-view{width:min(100%,1500px);margin:0 auto}.operations-header{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--ui-space-4);margin-bottom:var(--ui-space-5)}.operations-header h1{margin:0;font-size:clamp(1.55rem,3vw,2rem)}.operations-header p:not(.eyebrow){margin:var(--ui-space-2) 0 0;color:var(--ui-text-muted)}.eyebrow{margin:0 0 var(--ui-space-1);color:var(--ui-primary);font-size:var(--ui-text-xs);font-weight:800;text-transform:uppercase;letter-spacing:.08em}.operations-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:var(--ui-space-4)}.metric-card{min-width:0;padding:var(--ui-space-4)}.metric-card--warning{border-color:color-mix(in srgb,var(--ui-warning) 45%,var(--ui-border))}.metric-card header{display:flex;align-items:flex-start;gap:var(--ui-space-3);margin-bottom:var(--ui-space-4)}.metric-card h2{margin:0;font-size:var(--ui-text-lg)}.metric-card header p{margin:.25rem 0 0;color:var(--ui-text-muted);font-size:var(--ui-text-sm)}.metric-icon{width:42px;height:42px;display:grid;place-items:center;flex:0 0 auto;border-radius:var(--ui-radius-md);background:var(--ui-primary-soft);color:var(--ui-primary)}.metric-list{display:grid;margin:0}.metric-list>div{display:flex;justify-content:space-between;gap:var(--ui-space-3);padding:.6rem 0;border-top:1px solid var(--ui-border)}.metric-list dt{color:var(--ui-text-muted);text-transform:capitalize}.metric-list dd{margin:0;font-weight:700;text-align:right;overflow-wrap:anywhere}.metric-empty{color:var(--ui-text-muted)}.operations-error{display:flex;align-items:center;gap:var(--ui-space-3);padding:var(--ui-space-4);color:var(--ui-danger)}.operations-error div{display:grid;gap:.2rem;flex:1}.spinning{animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}@media(max-width:1100px){.operations-grid{grid-template-columns:1fr}}@media(max-width:600px){.operations-header{align-items:center;margin-bottom:var(--ui-space-3)}.operations-header button span{display:none}.operations-header button{width:44px;padding:0}.metric-card{padding:var(--ui-space-3)}.operations-error{align-items:flex-start;flex-wrap:wrap}}
.metric-group + .metric-group{margin-top:var(--ui-space-4)}.metric-group h3{margin:0 0 var(--ui-space-2);font-size:var(--ui-text-sm);font-weight:750}.metric-reasons{color:var(--ui-warning);margin:var(--ui-space-3) 0 0;padding-left:1.2em}.metric-list dt{min-width:0;overflow-wrap:anywhere}.metric-list dd{flex-shrink:0;max-width:48%}
@media(prefers-reduced-motion:reduce){.spinning{animation:none}}
</style>
