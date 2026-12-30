<template>
  <section v-if="scope" class="quota-panel ui-surface" :aria-label="title">
    <header>
      <div>
        <h2>{{ title }}</h2>
        <p>Новые медиа: внутренний учёт. Не включает загрузки и не меняет существующие сообщения.</p>
      </div>
      <button class="ui-button ui-button--secondary" type="button" :disabled="busy" @click="load">
        {{ conflict ? 'Обновить и проверить' : 'Обновить квоту' }}
      </button>
    </header>
    <p v-if="notice" role="status">{{ notice }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="quota">
      <dl>
        <div><dt>Лимит по умолчанию</dt><dd>{{ display(quota.default_limit_bytes) }}</dd></div>
        <template v-if="accountUid">
          <div><dt>Действующий лимит</dt><dd>{{ display(quota.effective_limit_bytes) }}</dd></div>
          <div><dt>Использовано</dt><dd>{{ display(quota.used_bytes) }}</dd></div>
          <div><dt>Зарезервировано</dt><dd>{{ display(quota.reserved_bytes) }}</dd></div>
          <div><dt>Доступно</dt><dd>{{ display(quota.remaining_bytes) }}</dd></div>
        </template>
      </dl>
      <form @submit.prevent="save">
        <label><input v-model="inherit" type="checkbox" :disabled="busy" @change="reviewed=false">
          {{ accountUid ? 'Наследовать общий лимит' : 'Лимит не задан (новые резервы запрещены)' }}
        </label>
        <label v-if="!inherit">Лимит в байтах
          <input v-model="draft" class="ui-input" inputmode="numeric" autocomplete="off" :disabled="busy" maxlength="19" @input="reviewed=false">
        </label>
        <small>0 байт запрещает новые резервы. Существующие данные и допущенные резервы не удаляются.</small>
        <label><input v-model="reviewed" type="checkbox" :disabled="busy || conflict || !valid || !dirty">
          {{ accountUid ? 'Подтверждаю изменение лимита этого Account' : 'Подтверждаю изменение общего лимита всех Account без индивидуального лимита' }}
        </label>
        <button class="ui-button" type="submit" :disabled="busy || conflict || !reviewed || !valid || !dirty">Сохранить лимит</button>
      </form>
      <details>
        <summary>Последние изменения ({{ quota.audit.length }})</summary>
        <ul v-if="quota.audit.length">
          <li v-for="event in quota.audit" :key="event.revision">
            {{ new Date(event.created_at).toLocaleString('ru-RU') }}:
            {{ display(event.old_limit_bytes) }} → {{ display(event.new_limit_bytes) }}
            <small>Account администратора: {{ event.actor_account_uid || '—' }}</small>
          </li>
        </ul>
        <p v-else>Изменений нет.</p>
      </details>
    </template>
    <p v-else-if="busy" role="status">Загрузка квоты…</p>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useStore } from 'vuex';
import AdminService from '@/API/Admin/AdminService';

const props = defineProps({ accountUid: { type: String, default: null } });
const store = useStore();
const scope = computed(() => {
  const identity = store.getters.getIdentity;
  return store.getters.isAuth && store.getters.isIdentityValidated && identity?.role === 'admin'
    && identity.account?.uid ? `${identity.account.uid}:${props.accountUid || 'default'}` : '';
});
const title = computed(() => props.accountUid ? 'Квота медиа Account' : 'Общая квота медиа');
const quota = ref(null), inherit = ref(true), draft = ref(''), reviewed = ref(false);
const busy = ref(false), conflict = ref(false), notice = ref(''), error = ref('');
const selected = computed(() => inherit.value ? null : draft.value);
const valid = computed(() => inherit.value || /^(0|[1-9][0-9]{0,18})$/.test(draft.value) && BigInt(draft.value) <= 9223372036854775807n);
const dirty = computed(() => quota.value && selected.value !== quota.value.configured_limit_bytes);
const display = (value) => value === null ? 'Не задан' : `${BigInt(value).toLocaleString('ru-RU')} байт`;
let sequence = 0, controller;
const reset = () => {
  sequence += 1; controller?.abort(); quota.value = null; busy.value = false; conflict.value = false;
  inherit.value = true; draft.value = ''; reviewed.value = false; notice.value = ''; error.value = '';
};
function accept(value, preserveDraft) {
  quota.value = value;
  if (!preserveDraft) {
    inherit.value = value.configured_limit_bytes === null;
    draft.value = value.configured_limit_bytes ?? '';
  }
}
function begin() {
  controller?.abort();
  controller = new AbortController();
  busy.value = true; error.value = ''; notice.value = ''; reviewed.value = false;
  const token = ++sequence, owner = scope.value, target = props.accountUid, signal = controller.signal;
  return { token, target, signal, current: () => token === sequence && owner === scope.value && !signal.aborted };
}
async function load() {
  if (!scope.value) return;
  const preserve = Boolean(dirty.value);
  const op = begin();
  try {
    const { data } = await AdminService.getMediaQuota(op.target, op.signal);
    if (!op.current()) return;
    if (data.quota.target_account_uid !== op.target) throw new Error('Unexpected Account');
    accept(data.quota, preserve);
    conflict.value = false;
    if (preserve) notice.value = 'Состояние обновлено. Проверьте новый лимит перед сохранением.';
  } catch (exc) {
    if (!op.current()) return;
    if (exc.response?.status === 403 || exc.response?.status === 404) reset();
    else conflict.value = true;
    error.value = 'Не удалось получить квоту. Проверьте доступ и повторите обновление.';
  } finally { if (op.current()) busy.value = false; }
}
async function save() {
  if (!scope.value || busy.value || conflict.value || !quota.value || !valid.value || !dirty.value || !reviewed.value) return;
  const payload = {
    limit_bytes: selected.value,
    expected_revision: quota.value.revision,
    expected_default_revision: quota.value.default_revision,
  };
  const op = begin();
  try {
    const { data } = await AdminService.updateMediaQuota(op.target, payload, op.signal);
    if (!op.current()) return;
    if (data.quota.target_account_uid !== op.target) throw new Error('Unexpected Account');
    accept(data.quota, false); notice.value = 'Лимит сохранён.';
  } catch (exc) {
    if (!op.current()) return;
    if (exc.response?.status === 403 || exc.response?.status === 404) reset();
    else conflict.value = true; // also uncertain network outcome: never auto-retry
    error.value = exc.response?.status === 409
      ? 'Лимит уже изменён. Обновите состояние и проверьте черновик.'
      : 'Не удалось подтвердить сохранение. Обновите состояние.';
  } finally { if (op.current()) busy.value = false; }
}
watch(scope, (value) => { reset(); if (value) load(); }, { immediate: true, flush: 'sync' });
onBeforeUnmount(reset);
</script>

<style scoped>
.quota-panel{margin:var(--ui-space-4) 0;padding:var(--ui-space-4);min-width:0;overflow-wrap:anywhere}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:var(--ui-space-3)}
h2{font-size:var(--ui-text-lg);margin:0}p,small,dt{color:var(--ui-text-muted)}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(7rem,1fr));gap:var(--ui-space-3);margin:var(--ui-space-3) 0}
dd{margin:0;font-weight:700}form{display:grid;gap:var(--ui-space-3);max-width:36rem}
label{display:flex;align-items:flex-start;gap:var(--ui-space-2)}label:has(.ui-input){flex-direction:column}
.ui-input{width:100%;min-width:0}form .ui-button{justify-self:start}
details{margin-top:var(--ui-space-4)}summary{cursor:pointer}li{margin:var(--ui-space-2) 0}li small{display:block}
[role=alert]{color:var(--ui-danger)}
@media(max-width:550px){header{flex-direction:column} .quota-panel{padding:var(--ui-space-3)}}
</style>
