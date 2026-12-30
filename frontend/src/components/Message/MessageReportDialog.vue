<template>
  <Teleport to="body">
    <dialog ref="dialog" class="message-report-dialog" aria-label="Пожаловаться на сообщение" @cancel.prevent="dismiss">
      <form @submit.prevent="submit">
        <h3>Пожаловаться на сообщение</h3>
        <p v-if="encrypted" class="privacy-note">Зашифрованное сообщение. Сервер не расшифровывает это сообщение. Передаётся только ссылка на сообщение, причина и ваш комментарий. Расшифрованный текст и ключи не отправляются.</p>
        <p v-else class="privacy-note">Проверяющим будет доступно только указанное сообщение, причина и ваш комментарий, а не история переписки.</p>
        <label>Причина
          <select v-model="category" :disabled="submitting">
            <option v-for="[value, label] in categories" :key="value" :value="value">{{ label }}</option>
          </select>
        </label>
        <label>Комментарий (необязательно)
          <textarea v-model.trim="description" rows="3" maxlength="2000" :disabled="submitting" placeholder="Коротко опишите проблему" />
        </label>
        <p v-if="error" class="report-error" role="alert">{{ error }}</p>
        <div class="report-actions">
          <button type="button" :disabled="submitting" @click="dismiss">Отмена</button>
          <button class="ui-button" type="submit" :disabled="submitting">{{ submitting ? 'Отправляем…' : 'Отправить' }}</button>
        </div>
      </form>
    </dialog>
  </Teleport>
</template>

<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import ModerationService from '@/API/ModerationService';

const props = defineProps({
  sourceType: { type: String, required: true },
  sourceUid: { type: String, required: true },
  encrypted: { type: Boolean, default: false },
});
const emit = defineEmits(['dismiss', 'submitted']);
const categories = [
  ['spam', 'Спам'], ['harassment', 'Преследование / оскорбления'],
  ['sexual', 'Сексуальный контент'], ['violence', 'Угрозы / насилие'],
  ['privacy', 'Нарушение приватности'], ['impersonation', 'Выдаёт себя за другого'],
  ['fraud', 'Мошенничество'], ['hate', 'Травля по признаку группы'],
  ['self_harm', 'Риск самоповреждения'], ['minor_safety', 'Безопасность несовершеннолетних'],
  ['other', 'Другое'],
];
const target = { source_type: props.sourceType, source_uid: props.sourceUid };
const dialog = ref(null), category = ref('harassment'), description = ref('');
const submitting = ref(false), error = ref('');
let active = true;
onMounted(() => dialog.value.showModal());
onBeforeUnmount(() => { active = false; dialog.value?.close(); });

const dismiss = () => { if (!submitting.value) emit('dismiss'); };
async function submit() {
  if (!active || submitting.value || props.sourceType !== target.source_type || props.sourceUid !== target.source_uid) return;
  submitting.value = true;
  error.value = '';
  try {
    const response = await ModerationService.createTrustSafetyReport({
      ...target, category: category.value, description: description.value || null,
    });
    if (response.status !== 201 || !response.data?.report?.uid) throw new Error('Unconfirmed report');
    if (active) emit('submitted', response.data.report.deduplicated ? 'Эта жалоба уже зарегистрирована' : 'Жалоба отправлена');
  } catch (failure) {
    if (!active) return;
    const status = failure.response?.status;
    error.value = status === 429 ? 'Слишком много новых жалоб. Попробуйте позже.'
      : [403, 404, 409].includes(status) ? 'На это сообщение сейчас нельзя пожаловаться.'
      : 'Не удалось отправить жалобу. Попробуйте ещё раз.';
  } finally {
    if (active) submitting.value = false;
  }
}
</script>

<style scoped>
.message-report-dialog{box-sizing:border-box;position:fixed;inset:0;margin:auto;width:min(92vw,460px);max-height:85dvh;overflow:auto;padding:1rem;border:1px solid var(--ui-border);border-radius:16px;background:var(--ui-surface-raised);color:var(--ui-text);box-shadow:var(--ui-shadow-lg)}
.message-report-dialog::backdrop{background:rgba(0,0,0,.55)}
form,label{display:grid;gap:.45rem}form{gap:.85rem}h3,p{margin:0}
label{font-size:.85rem;font-weight:600}
select,textarea{box-sizing:border-box;min-width:0;width:100%;padding:.55rem;border:1px solid var(--ui-border-strong);border-radius:8px;background:var(--ui-surface);color:var(--ui-text);font:inherit}
.privacy-note,.report-error{font-size:.82rem;line-height:1.45}
.privacy-note{color:var(--ui-text-muted)}.report-error{color:var(--ui-danger)}
.report-actions{display:flex;justify-content:flex-end;gap:.5rem;flex-wrap:wrap}
.report-actions>button:not(.ui-button){border:1px solid var(--ui-border);border-radius:8px;background:var(--ui-surface);color:var(--ui-text);padding:.5rem .75rem;cursor:pointer}
</style>
