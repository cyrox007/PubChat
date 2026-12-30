<template>
  <section v-if="scope" class="quota-card ui-surface" aria-labelledby="account-media-quota-title" :aria-busy="loading ? 'true' : 'false'">
    <header>
      <div>
        <p class="quota-eyebrow">Account · все ваши образы</p>
        <h2 id="account-media-quota-title">Использование хранилища</h2>
      </div>
      <button class="ui-button ui-button--secondary" type="button" :disabled="loading" @click="load">
        {{ error ? 'Повторить' : 'Обновить квоту' }}
      </button>
    </header>
    <p>Учёт новых медиа в вашем аккаунте. Старые вложения и сообщения сюда пока не входят.</p>
    <p v-if="loading" role="status">Загружаем данные хранилища…</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <template v-else-if="summary">
      <dl>
        <div><dt>Лимит</dt><dd data-quota="limit">{{ summary.limit_bytes === null ? 'Не настроен' : bytes(summary.limit_bytes) }}</dd></div>
        <div><dt>Использовано</dt><dd data-quota="used">{{ bytes(summary.used_bytes) }}</dd></div>
        <div><dt>Зарезервировано</dt><dd data-quota="reserved">{{ bytes(summary.reserved_bytes) }}</dd></div>
        <div><dt>Доступно</dt><dd data-quota="remaining">{{ bytes(summary.remaining_bytes) }}</dd></div>
      </dl>
      <p v-if="summary.limit_bytes === null">Новые резервы недоступны, пока лимит не настроен.</p>
      <p v-else-if="summary.remaining_bytes === '0'">Нет свободной квоты для новых резервов.</p>
      <p v-else>Зарезервированные байты учтены в доступном объёме. Это только просмотр квоты, не разрешение на загрузку.</p>
    </template>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useStore } from 'vuex';
import MediaQuotaService from '@/API/MediaQuotaService';

const store = useStore();
const scope = computed(() => {
  const identity = store.getters.getIdentity;
  return store.getters.isAuth && store.getters.isIdentityValidated && !store.getters.getAccessRestriction
    ? identity?.account?.uid || '' : '';
});
const summary = ref(null), loading = ref(false), error = ref('');
let generation = 0, controller;
const reset = () => {
  generation += 1;
  controller?.abort();
  summary.value = null;
  loading.value = false;
  error.value = '';
};
const isByteString = (value) => typeof value === 'string'
  && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
const isSummary = (value) => value && (value.limit_bytes === null || isByteString(value.limit_bytes))
  && ['used_bytes','reserved_bytes','remaining_bytes'].every(key => isByteString(value[key]));
const bytes = (value) => `${BigInt(value).toLocaleString('ru-RU')} байт`;

async function load() {
  if (!scope.value) return;
  reset();
  controller = new AbortController();
  const owner = scope.value, token = generation, signal = controller.signal;
  const current = () => owner === scope.value && token === generation && !signal.aborted;
  loading.value = true;
  try {
    const { data } = await MediaQuotaService.ownQuota(signal);
    if (!current()) return;
    if (data?.status !== 'ok' || !isSummary(data.quota)) throw new Error('Invalid quota summary');
    summary.value = data.quota;
  } catch (exc) {
    if (!current()) return;
    error.value = [401,403].includes(exc.response?.status)
      ? 'Квота недоступна для текущего сеанса.'
      : 'Не удалось получить состояние хранилища. Повторите попытку.';
  } finally { if (current()) loading.value = false; }
}
watch(scope, (value) => { reset(); if (value) load(); }, { immediate: true, flush: 'sync' });
onBeforeUnmount(reset);
</script>

<style scoped>
.quota-card{min-width:0;padding:clamp(1rem,3vw,1.5rem);border-radius:var(--ui-radius-xl);overflow-wrap:anywhere}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:var(--ui-space-3)}
h2{font-size:var(--ui-text-lg);margin:0}.quota-eyebrow{font-size:var(--ui-text-xs);margin:0 0 .25rem;font-weight:700}
p,dt{color:var(--ui-text-muted)}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(7rem,1fr));gap:var(--ui-space-3);margin:var(--ui-space-3) 0}
dd{margin:.25rem 0 0;font-weight:700;min-width:0}[role=alert]{color:var(--ui-danger)}
@media(max-width:550px){header{flex-direction:column}}
</style>
