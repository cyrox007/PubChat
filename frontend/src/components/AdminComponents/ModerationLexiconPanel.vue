<template>
  <section v-if="allowed" class="lexicon">
    <header class="lexicon__head">
      <div>
        <span class="lexicon__eyebrow">Настройки платформы · только администраторы</span>
        <h2>Словари и цензура</h2>
        <p>Проверяйте слова, фразы и варианты до включения. Пока работает только предпросмотр и shadow: сообщения пользователей не изменяются.</p>
      </div>
      <button class="ui-button ui-button--ghost" type="button" @click="expanded = !expanded">
        {{ expanded ? 'Свернуть' : 'Управлять правилами' }}
      </button>
    </header>
    <div class="lexicon__summary" aria-live="polite">
      <strong>Ревизия {{ policy.active_revision }}</strong>
      <span>Режим: {{ policy.mode === 'shadow' ? 'shadow — без блокировок' : 'выключен' }}</span>
      <span>{{ draft.length }} правил в редакторе</span>
      <span v-if="draftDirty" class="lexicon__warning">Есть несохранённые изменения</span>
      <span v-if="reviewRequired" class="lexicon__warning" role="status">Перед изменением режима проверьте актуальную политику.</span>
    </div>
    <div v-if="expanded" class="lexicon__body">
      <p v-if="notice" role="status" :class="['lexicon__notice', error ? 'lexicon__notice--error' : '']">{{ notice }}</p>
      <div class="lexicon__toolbar">
        <label>Загрузить ревизию
          <select v-model.number="selectedRevision" :disabled="busy" @change="chooseRevision">
            <option :value="0">Пустой словарь</option>
            <option v-for="rev in policy.revisions" :key="rev.revision" :value="rev.revision">#{{ rev.revision }} · {{ formatDate(rev.created_at) }}</option>
          </select>
        </label>
        <button type="button" class="ui-button ui-button--ghost" :disabled="busy || draft.length >= 200" @click="addRule">Добавить правило</button>
        <button v-if="draftDirty" type="button" class="ui-button ui-button--ghost" :disabled="busy" @click="loadRevision">Заменить черновик выбранной ревизией</button>
        <button type="button" class="ui-button ui-button--ghost" :disabled="busy" @click="refresh()">Обновить состояние</button>
      </div>
      <div class="lexicon__rules">
        <article v-for="(rule, index) in draft" :key="rule.uid" class="lexicon__rule">
          <div class="lexicon__row">
            <strong>Правило {{ index + 1 }}</strong>
            <label class="lexicon__toggle"><input v-model="rule.enabled" type="checkbox" @change="markDirty"> Активно</label>
            <button type="button" class="ui-button ui-button--ghost" :disabled="busy" @click="removeRule(index)">Удалить</button>
          </div>
          <div class="lexicon__grid">
            <label>Слово / фраза / основа
              <input v-model="rule.term" maxlength="120" placeholder="Введите выражение" @input="markDirty">
            </label>
            <label>Способ совпадения
              <select v-model="rule.match_mode" @change="markDirty">
                <option value="token">Точное слово</option>
                <option value="phrase">Фраза</option>
                <option value="stem">Основа слова и формы</option>
              </select>
            </label>
            <label>Язык
              <select v-model="rule.language" @change="markDirty"><option value="ru">Русский</option><option value="en">English</option></select>
            </label>
            <label>Категория
              <select v-model="rule.category" @change="markDirty">
                <option value="profanity">Нецензурная лексика</option>
                <option value="harassment">Оскорбления / травля</option>
                <option value="hate">Ненависть</option>
                <option value="fraud">Мошенничество</option>
                <option value="spam">Спам</option>
                <option value="other">Другое</option>
              </select>
            </label>
            <label>Строгость совпадения
              <select v-model="rule.severity" @change="markDirty"><option value="low">Низкая</option><option value="medium">Средняя</option><option value="high">Высокая</option></select>
            </label>
            <label>Области применения (можно выбрать несколько)
              <select v-model="rule.surfaces" multiple size="4" @change="markDirty">
                <option v-for="option in surfaceOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
              </select>
              <small>«Везде» нельзя совмещать с другими областями.</small>
            </label>
            <label>Предлагаемое действие
              <select v-model="rule.action" @change="markDirty">
                <option value="warn">Предупредить</option>
                <option value="mask">Скрыть выражение</option>
                <option value="reject">Не допустить публикацию</option>
                <option value="hold">На проверку</option>
              </select>
            </label>
            <label>Варианты (каждый с новой строки)
              <textarea v-model="rule.variantsText" rows="2" maxlength="2400" placeholder="Формы и маскированные варианты" @input="markDirty"></textarea>
            </label>
            <label>Исключения (каждое с новой строки)
              <textarea v-model="rule.exceptionsText" rows="2" maxlength="2400" placeholder="Разрешённые выражения" @input="markDirty"></textarea>
            </label>
          </div>
        </article>
        <p v-if="!draft.length" class="lexicon__empty">Словарь пуст. Добавьте первое правило — по умолчанию публикации не фильтруются.</p>
      </div>
      <div class="lexicon__grid">
        <label>Основание изменения
          <input v-model="reason" maxlength="500" placeholder="Почему добавляются или меняются правила">
        </label>
        <div class="lexicon__toolbar">
          <button type="button" class="ui-button" :disabled="busy || !draftDirty" @click="saveDraft">Сохранить новую ревизию</button>
          <button type="button" class="ui-button ui-button--ghost" :disabled="busy || !savedRevision || draftDirty || !canChangeMode" @click="activateShadow">Опубликовать в shadow</button>
          <button type="button" class="ui-button ui-button--ghost" :disabled="busy || !canChangeMode" @click="disable">Выключить политику</button>
        </div>
      </div>
      <details class="lexicon__import">
        <summary>Импорт / экспорт JSON и сравнение ревизий</summary>
        <p>Импорт заменяет содержимое локального редактора. Проверьте текст в симуляторе перед сохранением ревизии.</p>
        <textarea v-model="importText" rows="3" maxlength="150000" placeholder="[{...}] — массив правил"></textarea>
        <div class="lexicon__toolbar">
          <button type="button" class="ui-button ui-button--ghost" :disabled="busy" @click="importRules">Импортировать в редактор</button>
          <button type="button" class="ui-button ui-button--ghost" :disabled="busy" @click="exportRules">Скопировать JSON правил</button>
          <button type="button" class="ui-button ui-button--ghost" :disabled="busy" @click="compareRevision">Сравнить с активной</button>
        </div>
        <p v-if="compareSummary" aria-live="polite">{{ compareSummary }}</p>
      </details>
      <section class="lexicon__simulator">
        <h3>Проверка правил на примере</h3>
        <p>Введите тестовое сообщение. Его содержимое отправляется только в привилегированный API предпросмотра, не сохраняется в журнале и не публикуется.</p>
        <label>Область текста
          <select v-model="sampleSurface">
            <option v-for="option in surfaceOptions" :key="option.value" :value="option.value" :disabled="option.value === 'all'">{{ option.label }}</option>
          </select>
        </label>
        <textarea v-model="sample" rows="3" maxlength="4000" placeholder="Пример текста..." aria-label="Текст для проверки"></textarea>
        <button type="button" class="ui-button ui-button--ghost" :disabled="busy || !sample.trim()" @click="simulate">Проверить текст</button>
        <div v-if="simulation" class="lexicon__result" aria-live="polite">
          <strong>Совпадений: {{ simulation.matches.length }}</strong>
          <p>Было бы запрещено: {{ simulation.would_block ? 'да' : 'нет' }} · Реальное применение: нет</p>
          <p class="lexicon__preview">{{ simulation.preview }}</p>
          <ul>
            <li v-for="(match, index) in simulation.matches" :key="index">
              {{ match.category }} · {{ match.action }} · {{ match.match_kind }} · {{ match.start }}–{{ match.end }}
            </li>
          </ul>
        </div>
      </section>
      <section class="lexicon__simulator" aria-labelledby="lexicon-batch-title">
        <h3 id="lexicon-batch-title">Сравнение на тестовых примерах</h3>
        <p>Проверьте, как меняется действие правил относительно активной ревизии. Вводите только придуманные примеры, без настоящих сообщений и персональных данных. Результат агрегированный, ничего не публикуется и правила не активируются.</p>
        <label>Область сравнения
          <select v-model="batchSurface">
            <option v-for="option in surfaceOptions.filter(item => item.value !== 'all')" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
        <div v-for="(row, index) in batchRows" :key="row.id" class="lexicon__batch-row">
          <label>Тестовый пример {{ index + 1 }}
            <textarea v-model="row.text" rows="2" maxlength="160" placeholder="Придуманная фраза" />
          </label>
          <label>Ожидание {{ index + 1 }}
            <select v-model="row.expected">
              <option value="unmarked">Без оценки</option>
              <option value="no_match">Не должно быть совпадения</option>
              <option value="match">Ожидается совпадение</option>
            </select>
          </label>
          <button type="button" class="ui-button ui-button--ghost" :disabled="batchRows.length === 1" :aria-label="'Удалить пример ' + (index + 1)" @click="batchRows.splice(index, 1)">Удалить</button>
        </div>
        <div class="lexicon__toolbar">
          <button type="button" class="ui-button ui-button--ghost" :disabled="batchRows.length >= 10" @click="addBatchRow">Добавить пример</button>
          <span>{{ batchRows.length }} из 10 · {{ batchChars }} из 1000 символов</span>
          <button type="button" class="ui-button" :disabled="busy || !batchValid" @click="compareBatch">{{ busy ? 'Подождите…' : 'Сравнить активные правила и черновик' }}</button>
        </div>
        <p v-if="batchError" role="alert">{{ batchError }}</p>
        <div v-if="batchComparison" class="lexicon__result lexicon__batch-result" role="status">
          <strong>Изменилось воздействие: {{ batchComparison.changed }} из {{ batchComparison.total }}</strong>
          <p>Без изменений: {{ batchComparison.unchanged }}. Примеров с ручной оценкой: {{ batchComparison.labeled }}.</p>
          <p>Активная ревизия #{{ batchComparison.active_revision }} ({{ batchComparison.active_mode === 'shadow' ? 'shadow' : 'выключена' }}). Это только сравнение предполагаемого действия, не реальная фильтрация.</p>
          <table>
            <caption>Сводка тестовых примеров</caption>
            <thead><tr><th scope="col">Показатель</th><th scope="col">Активные</th><th scope="col">Черновик</th></tr></thead>
            <tbody><tr v-for="metric in batchMetrics" :key="metric.key">
              <th scope="row">{{ metric.label }}</th><td>{{ batchComparison.active[metric.key] }}</td><td>{{ batchComparison.draft[metric.key] }}</td>
            </tr></tbody>
          </table>
          <p>Ложные совпадения и пропуски считаются только по вашим ручным ожиданиям. Этот небольшой набор не подтверждает качество правил на реальных сообщениях.</p>
        </div>
      </section>
      <details>
        <summary>Журнал изменений политики</summary>
        <button class="ui-button ui-button--ghost" type="button" :disabled="busy" @click="loadAudit">Обновить журнал</button>
        <p v-if="!audit.length">Пока нет загруженных событий.</p>
        <ul>
          <li v-for="event in audit" :key="event.uid">
            {{ formatDate(event.created_at) }} — {{ event.action }}: #{{ event.previous_revision }} → #{{ event.next_revision }}, {{ event.previous_mode }} → {{ event.next_mode }}. {{ event.reason }}
          </li>
        </ul>
      </details>
    </div>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useStore } from 'vuex';
import ModerationService from '@/API/ModerationService';

const store = useStore();
const allowed = ref(false);
const expanded = ref(false);
const busy = ref(false);
const notice = ref('');
const error = ref(false);
const emptyPolicy = () => ({ active_revision: 0, activation_generation: null, mode: 'off', revisions: [] });
const policy = ref(emptyPolicy());
const acknowledgedGeneration = ref(null);
const reviewRequired = ref(false);
const validGeneration = value => Number.isSafeInteger(value) && value >= 0;
const canChangeMode = computed(() => allowed.value && !reviewRequired.value && validGeneration(acknowledgedGeneration.value) && acknowledgedGeneration.value === policy.value.activation_generation);
const identityScope = computed(() => JSON.stringify([store.getters.getAccount?.uid || store.getters.getUser?.uid || null, store.getters.getUser?.global_role || null]));
let scopeGeneration = 0;
let mounted = false;
let draftVersion = 0;
const currentScope = generation => mounted && generation === scopeGeneration;
const draft = ref([]);
const draftDirty = ref(false);
const selectedRevision = ref(0);
const savedRevision = ref(0);
const reason = ref('');
const sample = ref('');
const simulation = ref(null);
const audit = ref([]);
const importText = ref('');
const compareSummary = ref('');
const sampleSurface = ref('space_chat');
const batchSurface = ref('space_chat');
let nextBatchRow = 1;
const batchRows = ref([{ id: nextBatchRow++, text: '', expected: 'unmarked' }]);
const batchComparison = ref(null);
const batchError = ref('');
const batchMetrics = [
  { key: 'matched', label: 'Совпадение' },
  { key: 'display_changed', label: 'Изменился бы текст' },
  { key: 'would_block', label: 'Была бы остановлена публикация' },
  { key: 'false_positive', label: 'Ложное совпадение' },
  { key: 'false_negative', label: 'Пропущенное совпадение' },
];
const batchChars = computed(() => batchRows.value.reduce((sum, row) => sum + Array.from(row.text).length, 0));
const batchValid = computed(() => batchRows.value.length >= 1 && batchRows.value.length <= 10
  && batchChars.value <= 1000 && batchRows.value.every(row => row.text.trim() && Array.from(row.text).length <= 160));
const addBatchRow = () => { if (batchRows.value.length < 10) batchRows.value.push({ id: nextBatchRow++, text: '', expected: 'unmarked' }); };
let batchGeneration = 0;
const invalidateBatch = () => { batchGeneration++; batchComparison.value = null; batchError.value = ''; };
watch([batchSurface, batchRows, () => policy.value.active_revision, () => policy.value.mode, () => policy.value.activation_generation], invalidateBatch, { deep: true, flush: 'sync' });

const surfaceOptions = [
  { value: 'all', label: 'Везде (plaintext)' }, { value: 'space_chat', label: 'Сообщения Space' },
  { value: 'messenger_plaintext', label: 'Обычные личные сообщения' }, { value: 'profile', label: 'Профили' },
  { value: 'activity', label: 'Активности' }, { value: 'post', label: 'Посты' },
  { value: 'comment', label: 'Комментарии' }, { value: 'story', label: 'Истории' },
  { value: 'reel', label: 'Рилсы' }, { value: 'media_caption', label: 'Подписи медиа' },
];

const flash = (message, failed = false) => { notice.value = message; error.value = failed; };
const formatDate = (date) => date ? new Date(date).toLocaleString('ru-RU') : '';
const toEditor = (item) => ({
  ...item, uid: item.uid || crypto.randomUUID(),
  variantsText: (item.variants || []).join('\n'),
  exceptionsText: (item.exceptions || []).join('\n'),
  severity: item.severity || 'medium', surfaces: item.surfaces || ['all'],
});
const toWire = (item) => ({
  uid: item.uid, term: item.term.trim(), language: item.language,
  category: item.category, match_mode: item.match_mode, action: item.action,
  enabled: item.enabled, severity: item.severity, surfaces: item.surfaces,
  variants: item.variantsText.split('\n').map(x => x.trim()).filter(Boolean),
  exceptions: item.exceptionsText.split('\n').map(x => x.trim()).filter(Boolean),
});
const wireRules = () => draft.value.map(toWire);
const markDirty = () => { draftVersion++; draftDirty.value = true; simulation.value = null; compareSummary.value = ''; invalidateBatch(); };
const importRules = () => {
  try {
    const parsed = JSON.parse(importText.value);
    if (!Array.isArray(parsed) || parsed.length > 200 || parsed.some(x => !x || typeof x !== 'object' || typeof x.term !== 'string')) throw Error('invalid rules');
    draft.value = parsed.map(toEditor);
    markDirty();
    flash('Правила загружены в редактор. Проверьте их и сохраните ревизию.');
  } catch { flash('Некорректный JSON-массив правил (до 200 элементов).', true); }
};
const exportRules = async () => {
  const generation = scopeGeneration;
  try { await navigator.clipboard.writeText(JSON.stringify(wireRules(), null, 2)); if (currentScope(generation)) flash('JSON словаря скопирован.'); }
  catch { if (currentScope(generation)) flash('Буфер обмена недоступен. Нужен защищённый браузер.', true); }
};
const compareRevision = async () => {
  const generation = scopeGeneration, version = draftVersion, activeRevision = policy.value.active_revision;
  try {
    const base = (await ModerationService.lexiconRevision(activeRevision)).data.revision.rules || [];
    if (!currentScope(generation) || version !== draftVersion || activeRevision !== policy.value.active_revision) return;
    const stable = x => JSON.stringify(Object.keys(x).sort().map(key => [key, x[key]]));
    const before = new Map(base.map(x => [x.uid, stable(x)]));
    const after = new Map(wireRules().map(x => [x.uid, stable(x)]));
    const added = [...after.keys()].filter(id => !before.has(id)).length;
    const removed = [...before.keys()].filter(id => !after.has(id)).length;
    const changed = [...after.keys()].filter(id => before.has(id) && before.get(id) !== after.get(id)).length;
    compareSummary.value = `Относительно #${activeRevision}: добавлено ${added}, удалено ${removed}, изменено ${changed}.`;
  } catch (exc) { if (currentScope(generation) && !accessLost(exc)) flash('Сравнение ревизий не удалось.', true); }
};
const addRule = () => {
  draft.value.push(toEditor({ uid: crypto.randomUUID(), term: '', language: 'ru', category: 'profanity', match_mode: 'token', action: 'mask', severity: 'medium', surfaces: ['all'], enabled: true }));
  markDirty();
};
const removeRule = (index) => { draft.value.splice(index, 1); markDirty(); };

const clearScope = () => {
  scopeGeneration++;
  allowed.value = false;
  busy.value = false;
  expanded.value = false;
  policy.value = emptyPolicy();
  acknowledgedGeneration.value = null;
  reviewRequired.value = false;
  draft.value = [];
  draftVersion++;
  draftDirty.value = false;
  selectedRevision.value = 0;
  savedRevision.value = 0;
  reason.value = '';
  sample.value = '';
  simulation.value = null;
  audit.value = [];
  importText.value = '';
  compareSummary.value = '';
  batchRows.value = [{ id: nextBatchRow++, text: '', expected: 'unmarked' }];
  invalidateBatch();
  flash('');
};
const accessLost = exc => {
  if ([401, 403].includes(exc.response?.status)) { clearScope(); return true; }
  return false;
};
const updatePolicy = (value, { acknowledge = false } = {}) => {
  policy.value = value;
  if (acknowledge) acknowledgedGeneration.value = validGeneration(value.activation_generation) ? value.activation_generation : null;
  reviewRequired.value = !validGeneration(acknowledgedGeneration.value) || acknowledgedGeneration.value !== value.activation_generation;
  invalidateBatch();
  simulation.value = null;
  compareSummary.value = '';
};
const refresh = async (initial = false) => {
  if (busy.value) return;
  const generation = scopeGeneration;
  busy.value = true;
  try {
    const response = await ModerationService.lexiconPolicy();
    if (!currentScope(generation)) return;
    const initialize = initial || !allowed.value;
    allowed.value = true;
    updatePolicy(response.data.policy, { acknowledge: true });
    if (initialize) {
      selectedRevision.value = policy.value.active_revision;
      savedRevision.value = policy.value.active_revision;
      draft.value = (policy.value.active_rules || []).map(toEditor);
      draftDirty.value = false;
      draftVersion++;
    }
    flash(reviewRequired.value ? 'Сервер не подтвердил версию состояния. Изменение режима недоступно.' :
      initialize ? '' : 'Состояние политики обновлено. Текущий черновик сохранён.', reviewRequired.value);
  } catch (exc) {
    if (!currentScope(generation) || accessLost(exc)) return;
    reviewRequired.value = true;
    flash('Не удалось загрузить актуальное состояние словаря. Черновик сохранён.', true);
  } finally { if (currentScope(generation)) busy.value = false; }
};
const chooseRevision = () => {
  if (draftDirty.value) {
    flash('Есть несохранённые изменения. Чтобы заменить их, явно загрузите выбранную ревизию.', true);
    return;
  }
  return loadRevision();
};
const loadRevision = async () => {
  if (busy.value) return;
  const generation = scopeGeneration, revision = selectedRevision.value, version = draftVersion;
  busy.value = true;
  try {
    const res = await ModerationService.lexiconRevision(revision);
    if (!currentScope(generation) || version !== draftVersion || revision !== selectedRevision.value) return;
    invalidateBatch();
    draft.value = (res.data.revision.rules || []).map(toEditor);
    savedRevision.value = revision;
    draftDirty.value = false;
    draftVersion++;
    simulation.value = null;
    flash('');
  } catch (exc) { if (currentScope(generation) && !accessLost(exc)) flash('Не удалось загрузить ревизию.', true); }
  finally { if (currentScope(generation)) busy.value = false; }
};
const saveDraft = async () => {
  if (busy.value) return;
  const generation = scopeGeneration, version = draftVersion;
  busy.value = true;
  try {
    const res = await ModerationService.saveLexiconRevision({ rules: wireRules(), reason: reason.value });
    if (!currentScope(generation)) return;
    savedRevision.value = res.data.revision.revision;
    selectedRevision.value = savedRevision.value;
    draftDirty.value = version !== draftVersion;
    flash('Черновик #' + savedRevision.value + ' сохранён. Пока никого не фильтрует.');
    try {
      const p = await ModerationService.lexiconPolicy();
      if (!currentScope(generation)) return;
      updatePolicy(p.data.policy);
      if (reviewRequired.value) flash('Черновик сохранён, но активная политика изменилась. Обновите состояние перед публикацией.', true);
    } catch (exc) {
      if (!currentScope(generation) || accessLost(exc)) return;
      reviewRequired.value = true;
      flash('Черновик сохранён. Не удалось подтвердить актуальное состояние политики; обновите его перед публикацией.', true);
    }
  } catch (exc) { if (currentScope(generation) && !accessLost(exc)) flash('Не удалось сохранить: проверьте длину выражений, основы слов, варианты и причину.', true); }
  finally { if (currentScope(generation)) busy.value = false; }
};
const setMode = async (revision, mode) => {
  if (busy.value || !canChangeMode.value) return;
  const generation = scopeGeneration, expected_generation = acknowledgedGeneration.value;
  let committed = false;
  busy.value = true;
  try {
    const response = await ModerationService.activateLexiconRevision({ revision, mode, reason: reason.value, expected_generation });
    if (!currentScope(generation)) return;
    committed = true;
    const result = response.data.policy;
    const confirmed = result?.activation_generation;
    if (!validGeneration(confirmed)) throw new Error('Missing activation generation');
    // A successful write acknowledges exactly its own committed generation,
    // never a later competing change discovered by the following GET.
    acknowledgedGeneration.value = confirmed;
    const p = await ModerationService.lexiconPolicy();
    if (!currentScope(generation)) return;
    updatePolicy(p.data.policy);
    flash(reviewRequired.value ? 'Режим успел измениться снова. Обновите состояние и проверьте политику.' :
      mode === 'shadow' ? 'Ревизия активна только в shadow. Автоматической цензуры сообщений пока нет.' : 'Политика выключена.', reviewRequired.value);
  } catch (exc) {
    if (!currentScope(generation) || accessLost(exc)) return;
    const type = exc.response?.data?.detail?.error_type;
    if (exc.response?.status === 409 && type === 'lexicon_activation_conflict') {
      reviewRequired.value = true;
      // Show the new state if available, without acknowledging it, discarding
      // the draft or silently retrying an administrator's mode change.
      try {
        const p = await ModerationService.lexiconPolicy();
        if (!currentScope(generation)) return;
        updatePolicy(p.data.policy);
      } catch (readError) {
        if (!currentScope(generation) || accessLost(readError)) return;
      }
      reviewRequired.value = true;
      flash('Активная политика изменилась у другого администратора. Черновик сохранён. Обновите состояние и повторите решение осознанно.', true);
    } else {
      reviewRequired.value = committed || !exc.response || exc.response.status >= 500;
      flash(reviewRequired.value ? 'Результат изменения не подтверждён. Обновите состояние перед повтором.' :
        'Не удалось изменить политику. Укажите причину не менее пяти символов.', true);
    }
  } finally { if (currentScope(generation)) busy.value = false; }
};
const activateShadow = () => { if (savedRevision.value && !draftDirty.value) return setMode(savedRevision.value, 'shadow'); };
const disable = () => setMode(policy.value.active_revision, 'off');
const simulate = async () => {
  if (busy.value) return;
  const generation = scopeGeneration, version = draftVersion;
  busy.value = true;
  try {
    const result = await ModerationService.simulateLexicon({ text: sample.value, surface: sampleSurface.value, rules: wireRules() });
    if (!currentScope(generation) || version !== draftVersion) return;
    simulation.value = result.data.simulation;
    flash('Результат рассчитан. Тестовый текст не был опубликован.');
  } catch (exc) { if (currentScope(generation) && !accessLost(exc)) flash('Проверка не выполнена: проверьте корректность правил и соединение.', true); }
  finally { if (currentScope(generation)) busy.value = false; }
};
const compareBatch = async () => {
  if (busy.value || !batchValid.value) return;
  const payload = {
    expected_active_revision: policy.value.active_revision,
    surface: batchSurface.value,
    samples: batchRows.value.map(({ text, expected }) => ({ text, expected })),
    rules: wireRules(),
  };
  const generation = ++batchGeneration, scope = scopeGeneration;
  batchComparison.value = null;
  batchError.value = '';
  busy.value = true;
  try {
    const response = await ModerationService.compareLexiconBatch(payload);
    if (!currentScope(scope) || generation !== batchGeneration) return;
    const comparison = response.data?.comparison;
    if (!comparison || comparison.active_revision !== payload.expected_active_revision || comparison.enforced !== false) {
      batchError.value = 'Не удалось подтвердить результат сравнения.';
      return;
    }
    batchComparison.value = comparison;
  } catch (error) {
    if (!currentScope(scope) || generation !== batchGeneration) return;
    if (accessLost(error)) return;
    batchError.value = error.response?.status === 409
      ? 'Активная ревизия изменилась. Обновите словарь и повторите сравнение.'
      : error.response?.data?.detail?.error_type === 'lexicon_batch_work_budget_exceeded'
        ? 'Для большого словаря уменьшите число или длину тестовых примеров.'
        : 'Сравнение не выполнено. Проверьте правила, примеры и соединение.';
  } finally { if (currentScope(scope)) busy.value = false; }
};
const loadAudit = async () => {
  if (busy.value) return;
  const generation = scopeGeneration;
  busy.value = true;
  try {
    const result = await ModerationService.lexiconAudit({ limit: 50 });
    if (currentScope(generation)) audit.value = result.data.events || [];
  } catch (exc) { if (currentScope(generation) && !accessLost(exc)) flash('Не удалось загрузить аудит.', true); }
  finally { if (currentScope(generation)) busy.value = false; }
};
watch(identityScope, () => {
  if (!mounted) return;
  clearScope();
  if (store.getters.getAccount?.uid || store.getters.getUser?.uid) refresh(true);
}, { flush: 'sync' });
onMounted(() => { mounted = true; refresh(true); });
onBeforeUnmount(() => { mounted = false; clearScope(); });
</script>

<style scoped>
.lexicon { border:1px solid var(--ui-border);border-radius:var(--ui-radius-xl);background:var(--ui-surface);padding:clamp(1rem,2vw,1.5rem);display:grid;gap:1rem }
.lexicon__head,.lexicon__toolbar,.lexicon__row {display:flex;align-items:center;justify-content:space-between;gap:.75rem;flex-wrap:wrap}
.lexicon__head h2{margin:.3rem 0}.lexicon__head p,.lexicon__simulator p{color:var(--ui-text-muted);margin:.3rem 0;max-width:54rem}
.lexicon__eyebrow{font-weight:700;font-size:.73rem;color:var(--ui-primary);text-transform:uppercase}
.lexicon__summary{display:flex;gap:.7rem;align-items:center;flex-wrap:wrap;font-size:.84rem;color:var(--ui-text-muted)}
.lexicon__summary>*{padding:.25rem .5rem;border-radius:.5rem;background:var(--ui-surface-muted)}
.lexicon__warning{color:var(--ui-danger)!important}
.lexicon__body,.lexicon__rules,.lexicon__rule,.lexicon__simulator{display:grid;gap:.75rem}
.lexicon__rule,.lexicon__simulator{border:1px solid var(--ui-border);border-radius:var(--ui-radius-lg);padding:1rem}
.lexicon__grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:.75rem}
.lexicon label{display:grid;gap:.35rem;font-size:.83rem}
.lexicon input,.lexicon select,.lexicon textarea{width:100%;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);padding:.55rem .65rem;background:var(--ui-surface);color:var(--ui-text)}
.lexicon .lexicon__toggle{display:flex;align-items:center}.lexicon__toggle input{width:auto}
.lexicon__notice{padding:.65rem;border-radius:var(--ui-radius-md);background:var(--ui-primary-soft)}.lexicon__notice--error{background:var(--ui-danger-soft);color:var(--ui-danger)}
.lexicon__result{padding:.85rem;border-radius:var(--ui-radius-md);background:var(--ui-surface-muted)}
.lexicon__batch-row{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr) auto;gap:.65rem;align-items:end}
.lexicon__batch-result{overflow-x:auto}.lexicon__batch-result table{width:100%;border-collapse:collapse;font-size:.85rem}.lexicon__batch-result caption{text-align:left;font-weight:600;margin-bottom:.35rem}.lexicon__batch-result th,.lexicon__batch-result td{border-bottom:1px solid var(--ui-border);padding:.45rem;text-align:left}.lexicon__batch-result td{text-align:center}
@media(max-width:680px){.lexicon__batch-row{grid-template-columns:1fr}}
.lexicon__preview{white-space:pre-wrap;overflow-wrap:anywhere}
.lexicon__empty{color:var(--ui-text-muted)}
@media(max-width:700px){.lexicon__head{display:grid}.lexicon__head button{justify-self:start}.lexicon__toolbar>*{max-width:100%}}
</style>
