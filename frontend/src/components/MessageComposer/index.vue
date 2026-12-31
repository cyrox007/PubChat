<template>
  <section class="composer" :class="{ disabled: isDisabled }">
    <div v-if="pendingState" class="composer__delivery" :role="pendingState.status === 'sending' ? 'status' : 'alert'">
      <span v-if="pendingState.status === 'sending'">Ожидаем подтверждение отправки. Новые правки текста сохранятся…</span>
      <template v-else>
        <span>{{ pendingState.retryUnsafe ? 'Не удалось подтвердить защищённую отправку. Черновик сохранён: проверьте историю разговора.' : 'Сообщение не подтверждено. Черновик сохранён. Повтор отправит исходный пакет без новых правок.' }}</span>
        <button v-if="!pendingState.retryUnsafe" type="button" :disabled="isDisabled || sending" @click="retryPending">Повторить отправку</button>
        <button type="button" :disabled="sending" @click="deferSend">Снять ожидание</button>
      </template>
    </div>
    <p v-if="sendError && !pendingState" class="composer__error" role="alert">{{ sendError }}</p>
    <div v-if="replyTo" class="composer__reply">
      <div><strong>{{ replyTo.sender?.name || 'Пользователь' }}</strong><span>{{ truncate(replyTo.content, 72) }}</span></div>
      <button type="button" aria-label="Отменить ответ" :disabled="Boolean(pendingState) || sending" @click="clearReply"><i class="fas fa-times"></i></button>
    </div>

    <div v-if="selectedFiles.length" class="composer__files">
      <div v-for="(file,index) in selectedFiles" :key="`${file.name}-${index}`" class="composer-file">
        <img v-if="isImage(file)" :src="thumbnail(file)" alt="" />
        <i v-else :class="getFileIcon(file.type)"></i>
        <span>{{ file.name }}</span>
        <button type="button" aria-label="Удалить файл" :disabled="Boolean(pendingState) || sending" @click="removeFile(index)"><i class="fas fa-times"></i></button>
      </div>
    </div>

    <p v-if="attachmentError" role="alert" class="composer__disabled">{{ attachmentError }}</p>
    <p v-if="filesPreparing" role="status">Подготовка файлов…</p>
    <div v-if="isRecording" class="recorder">
      <span class="recorder__dot"></span>
      <strong>{{ recordingKind === 'voice' ? 'Голосовое' : 'Видео' }}</strong>
      <span class="recorder__time">{{ formatTime(recordingSeconds) }}</span>
      <div class="recorder__level"><span :style="{ width: `${Math.max(4,audioLevel * 100)}%` }"></span></div>
      <button type="button" class="icon-btn danger" aria-label="Отменить запись" @click="cancelRecording"><i class="fas fa-trash"></i></button>
      <button type="button" class="icon-btn" aria-label="Остановить запись" @click="stopRecording"><i class="fas fa-stop"></i></button>
    </div>

    <div v-else-if="recordedMedia" class="recorded-preview">
      <VoiceMessage v-if="recordedMedia.kind === 'voice'" :src="recordedMedia.url" :duration="recordedMedia.duration" :waveform="recordedMedia.waveform" />
      <VideoMessage v-else :src="recordedMedia.url" :duration="recordedMedia.duration" />
      <div class="recorded-preview__actions">
        <button type="button" class="icon-btn danger" aria-label="Удалить запись" :disabled="Boolean(pendingState) || sending" @click="clearRecording"><i class="fas fa-trash"></i></button>
        <button type="button" class="icon-btn primary" aria-label="Отправить запись" :disabled="isDisabled || sending || Boolean(pendingState) || filesPreparing > 0" @click="prepareMessage"><i class="fas fa-paper-plane"></i></button>
      </div>
    </div>

    <div v-else class="composer__bar">
      <button type="button" class="icon-btn" aria-label="Эмодзи" @click="toggleEmojiPicker"><i class="fas fa-smile"></i></button>
      <input ref="textInput" v-model="messageInput" type="text" placeholder="Сообщение" :disabled="isDisabled" @keydown.enter.prevent="prepareMessage" />
      <button type="button" class="icon-btn" aria-label="Прикрепить файл" :disabled="isDisabled || sending || Boolean(pendingState) || filesPreparing > 0" @click="selectFile"><i class="fas fa-paperclip"></i></button>
      <template v-if="hasOutgoingContent">
        <button type="button" class="icon-btn primary" aria-label="Отправить" :disabled="isDisabled || sending || Boolean(pendingState) || filesPreparing > 0" @click="prepareMessage"><i class="fas fa-paper-plane"></i></button>
      </template>
      <template v-else>
        <button type="button" class="icon-btn" :class="{ active: recordingKind === 'voice' }" aria-label="Записать голосовое" :disabled="isDisabled || sending || Boolean(pendingState)" @click="startRecording('voice')"><i class="fas fa-microphone"></i></button>
        <button type="button" class="icon-btn" :class="{ active: recordingKind === 'video' }" aria-label="Записать видео" :disabled="isDisabled || sending || Boolean(pendingState)" @click="startRecording('video')"><i class="fas fa-video"></i></button>
      </template>
    </div>

    <input ref="fileInput" class="visually-hidden" type="file" multiple :disabled="isDisabled || sending || Boolean(pendingState) || filesPreparing > 0" accept="image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif,.heic,.heif,video/mp4,video/webm,video/ogg,audio/mpeg,audio/wav,audio/ogg,audio/webm,.pdf,.docx,.xlsx" @change="handleFileUpload" />
    <EmojiPicker @emoji-selected="insertEmoji" :is-show="isEmojiPickerVisible" />
    <p v-if="isDisabled" class="composer__disabled">Отправка сообщений ограничена.</p>
  </section>
</template>

<script setup>
import { computed, nextTick, onUnmounted, ref, shallowRef, watch } from 'vue';
import { v4 as uuidv4 } from 'uuid';
import {
  readConversationDraft, writeConversationDraft, readDraftRevision, readPendingSend, readDraftGeneration,
  subscribePendingSend, startPendingSend, updatePendingSend, completePendingSend, deferPendingSend,
} from '@/utils/conversationDrafts';
import { isCanonicalDelivery } from '@/utils/messageConfirmation';
import { attachmentSelectionError, mediaFamily } from '@/utils/chatMessageBudget';
import imageCompression from 'browser-image-compression';
import compressionWorkerUrl from 'browser-image-compression/dist/browser-image-compression.js?url';
import { MAX_CHAT_FILE_BYTES, MAX_CHAT_FILES, MAX_CHAT_TOTAL_BYTES, HEIF_TYPES, prepareChatImage, compressChatRasterWithinBudget } from '@/utils/chatAttachmentImages';
import EmojiPicker from './EmojiPicker.vue';
import VoiceMessage from '@/components/Message/VoiceMessage.vue';
import VideoMessage from '@/components/Message/VideoMessage.vue';

const props = defineProps({
  draftKey: { type: String, default: '' },
  replyTo: { type: Object, default: null },
  isDisabled: { type: Boolean, default: false },
  sendMessage: { type: Function, required: true },
  validateMessage: { type:Function, default:null },
  deliveryMessages: { type: Array, default: () => [] },
  senderUid: { type: String, default: '' },
});

const key = props.draftKey; // component is keyed by the exact conversation
const generation = readDraftGeneration();
const initialPending = readPendingSend(key);
const pendingState = shallowRef(initialPending ? { ...initialPending } : null);
const messageInput = ref(readConversationDraft(key));
watch(messageInput, value => { if (generation === readDraftGeneration()) writeConversationDraft(key, value); }, { flush: 'sync' });
const replyTo = ref(initialPending?.snapshot.reply || props.replyTo || null);
let replyVersion = initialPending?.snapshot.replyVersion || 0;
const selectedFiles = ref(initialPending?.snapshot.files.slice() || []);
const isEmojiPickerVisible = ref(false);
const fileInput = ref(null);
const textInput = ref(null);
const isRecording = ref(false);
const recordingKind = ref('voice');
const restoredRecording = initialPending?.snapshot.recording;
const recordedMedia = ref(restoredRecording ? { ...restoredRecording, url: URL.createObjectURL(restoredRecording.blob) } : null);
const mediaRecorder = ref(null);
const recordingStream = ref(null);
const recordingChunks = ref([]);
const recordingStartedAt = ref(0);
const recordingSeconds = ref(0);
const recordingTimer = ref(null);
const audioContext = ref(null);
const analyser = ref(null);
const audioLevel = ref(0);
const waveformSamples = ref([]);
const sending = ref(false);
const filesPreparing = ref(0);
const attachmentError = ref('');
let attachmentErrorVersion = initialPending?.snapshot.attachmentErrorVersion || 0;
const sendError = ref('');
let mounted = true;

const allowedMimeTypes = [
  'image/jpeg','image/png','image/gif','image/webp',...HEIF_TYPES,'video/mp4','video/webm','video/ogg',
  'audio/mpeg','audio/wav','audio/ogg','audio/webm','application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];
const hasOutgoingContent = computed(() => Boolean(messageInput.value.trim() || selectedFiles.value.length));

const selectFile = () => fileInput.value?.click();
const isImage = (file) => file.type?.startsWith('image/');
const thumbnail = (file) => URL.createObjectURL(file);
const getFileIcon = (type = '') => type.startsWith('video/') ? 'fas fa-file-video' : type.startsWith('audio/') ? 'fas fa-file-audio' : type.includes('pdf') ? 'fas fa-file-pdf' : 'fas fa-file';
const truncate = (text,length) => String(text || '').length > length ? `${String(text).slice(0,length)}…` : String(text || '');
const formatTime = (seconds) => { const value = Math.max(0,Math.floor(Number(seconds)||0)); return `${Math.floor(value/60)}:${String(value%60).padStart(2,'0')}`; };

// The library's default worker imports a jsDelivr script. Load the exact
// installed UMD asset instead, from the same origin as the running app.
const compressImage = file => compressChatRasterWithinBudget(
  file, imageCompression, new URL(compressionWorkerUrl, window.location.href).href,
);
const handleFileUpload = async (event) => {
  const target = event.target;
  const incoming = Array.from(target.files || []);
  target.value = '';
  const active = () => mounted && generation === readDraftGeneration();
  if (!active() || pendingState.value || sending.value || filesPreparing.value || props.isDisabled) return;
  attachmentErrorVersion++;
  attachmentError.value = '';
  filesPreparing.value++;
  const errors = new Set();
  try {
    for (const file of incoming) {
      if (!active()) break;
      if (!file.size || file.size > MAX_CHAT_FILE_BYTES) { errors.add('Файл превышает допустимый размер 10 МБ или пуст.'); continue; }
      if (!allowedMimeTypes.includes(file.type)) { errors.add('Этот тип файла не поддерживается. Для фото выберите JPEG или PNG.'); continue; }
      const selectionError = attachmentSelectionError(selectedFiles.value,file,JSON.parse(key || '[]')[2]);
      if (selectionError) { errors.add(selectionError); continue; }
      if (selectedFiles.value.length >= MAX_CHAT_FILES) { errors.add('Слишком много файлов в одном сообщении.'); break; }
      try {
        const prepared = isImage(file) ? await prepareChatImage(file, compressImage) : file;
        if (!active()) break;
        if (selectedFiles.value.reduce((sum, item) => sum + item.size, 0) + prepared.size > MAX_CHAT_TOTAL_BYTES) { errors.add('Общий размер файлов в сообщении превышает 11 МБ (с учётом кодирования).'); continue; }
        selectedFiles.value.push(prepared);
      } catch (_) {
        errors.add(HEIF_TYPES.includes(file.type) ? 'Не удалось преобразовать HEIC/HEIF. Выберите JPEG или PNG.' : 'Не удалось прочитать файл. Выберите другой файл.');
      }
    }
  } finally {
    if (active()) attachmentError.value = [...errors].join(' ');
    filesPreparing.value--;
  }
};
const removeFile = (index) => selectedFiles.value.splice(index,1);

const toggleEmojiPicker = () => { isEmojiPickerVisible.value = !isEmojiPickerVisible.value; };
const insertEmoji = (emoji) => { messageInput.value += emoji; isEmojiPickerVisible.value = false; nextTick(() => textInput.value?.focus()); };
const setReply = (message) => { if (pendingState.value || sending.value) return; replyVersion++; replyTo.value = message; nextTick(() => textInput.value?.focus()); };
const clearReply = () => { replyVersion++; replyTo.value = null; };
const focusInput = () => textInput.value?.focus();


const chooseMimeType = (kind) => {
  const candidates = kind === 'video'
    ? ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm']
    : ['audio/webm;codecs=opus','audio/webm'];
  return candidates.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || '';
};
const updateAudioLevel = () => {
  if (!analyser.value || !isRecording.value) return;
  const data = new Uint8Array(analyser.value.frequencyBinCount);
  analyser.value.getByteFrequencyData(data);
  const level = data.length ? data.reduce((sum,n) => sum+n,0)/(data.length*255) : 0;
  audioLevel.value = level;
  if (waveformSamples.value.length < 96 && Math.random() > .55) waveformSamples.value.push(Math.round(Math.max(.08,level)*100));
  requestAnimationFrame(updateAudioLevel);
};
const startRecording = async (kind) => {
  if (props.isDisabled || pendingState.value || sending.value || isRecording.value || !navigator.mediaDevices?.getUserMedia) return;
  recordingKind.value = kind;
  try {
    const stream = await navigator.mediaDevices.getUserMedia(kind === 'video' ? { audio:true,video:{ facingMode:'user',width:{ ideal:720 },height:{ ideal:720 } } } : { audio:true });
    recordingStream.value = stream;
    const mimeType = chooseMimeType(kind);
    const recorder = new MediaRecorder(stream,mimeType ? { mimeType } : undefined);
    mediaRecorder.value = recorder;
    recordingChunks.value = [];
    waveformSamples.value = [];
    recorder.ondataavailable = (event) => { if (event.data?.size) recordingChunks.value.push(event.data); };
    recorder.onstop = finalizeRecording;
    audioContext.value = new (window.AudioContext || window.webkitAudioContext)();
    analyser.value = audioContext.value.createAnalyser();
    analyser.value.fftSize = 128;
    audioContext.value.createMediaStreamSource(stream).connect(analyser.value);
    recorder.start(250);
    recordingStartedAt.value = performance.now();
    recordingSeconds.value = 0;
    isRecording.value = true;
    recordingTimer.value = window.setInterval(() => { recordingSeconds.value = (performance.now()-recordingStartedAt.value)/1000; },250);
    updateAudioLevel();
  } catch (error) {
    console.error('Media recording permission failed',error);
    alert(kind === 'video' ? 'Не удалось получить доступ к камере и микрофону' : 'Не удалось получить доступ к микрофону');
  }
};
const stopRecording = () => { if (isRecording.value && mediaRecorder.value?.state !== 'inactive') mediaRecorder.value.stop(); isRecording.value = false; };
const cancelRecording = () => {
  if (mediaRecorder.value) mediaRecorder.value.onstop = null;
  if (mediaRecorder.value?.state !== 'inactive') mediaRecorder.value.stop();
  teardownCapture();
  recordedMedia.value = null;
};
const teardownCapture = () => {
  isRecording.value = false;
  if (recordingTimer.value) window.clearInterval(recordingTimer.value);
  recordingTimer.value = null;
  recordingStream.value?.getTracks()?.forEach((track) => track.stop());
  recordingStream.value = null;
  audioContext.value?.close?.().catch?.(() => null);
  audioContext.value = null;
  analyser.value = null;
  audioLevel.value = 0;
};
const finalizeRecording = () => {
  const duration = Math.max(.1,(performance.now()-recordingStartedAt.value)/1000);
  const kind = recordingKind.value;
  const mime = mediaRecorder.value?.mimeType || (kind === 'video' ? 'video/webm' : 'audio/webm');
  const blob = new Blob(recordingChunks.value,{ type:mime });
  if (blob.size) recordedMedia.value = { kind,url:URL.createObjectURL(blob),blob,duration,waveform:[...waveformSamples.value] };
  teardownCapture();
};
const clearRecording = () => { if (recordedMedia.value?.url) URL.revokeObjectURL(recordedMedia.value.url); recordedMedia.value = null; recordingChunks.value = []; sendError.value = ''; };

const fileAsDataUrl = (file) => new Promise((resolve,reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file); });
const determineContentType = ({ recording, files }) => {
  if (recording) return recording.kind;
  if (files.length) {
    return mediaFamily(files[0].type);
  }
  return 'text';
};
const unsubscribePending = subscribePendingSend(key, (entry, completed) => {
  pendingState.value = entry ? { ...entry } : null;
  if (!completed) return;
  const { snapshot } = completed.entry;
  if (attachmentErrorVersion === snapshot.attachmentErrorVersion) attachmentError.value = '';
  if (completed.clearText && messageInput.value === snapshot.text) messageInput.value = '';
  selectedFiles.value = selectedFiles.value.filter(file => !snapshot.files.includes(file));
  if (recordedMedia.value?.blob && recordedMedia.value.blob === snapshot.recording?.blob) clearRecording();
  if (replyVersion === snapshot.replyVersion && replyTo.value?.uid && replyTo.value.uid === snapshot.reply?.uid) clearReply();
});
// A delayed echo after timeout/navigation is still a valid confirmation.
// Unknown encrypted batches require every individual canonical message.
watch(() => props.deliveryMessages, rows => {
  const entry = readPendingSend(key);
  if (!entry || !entry.mode || entry.status === 'sending') return;
  const ids = entry.mode === 'encrypted' ? entry.payload.attachmentFrontIds : [entry.payload.frontId];
  if (ids.every(id => rows.some(row => isCanonicalDelivery(row, entry.scope, id)))) completePendingSend(key, entry);
}, { deep: true, immediate: true });

const submitPending = async (entry, retry = false) => {
  if (sending.value || readPendingSend(key) !== entry) return;
  if (props.isDisabled) { updatePendingSend(key, entry, {status:'error', mode:'plaintext'}); return; }
  sending.value = true;
  sendError.value = '';
  updatePendingSend(key, entry, { status:'sending' });
  try {
    const response = await props.sendMessage(entry.payload, retry, entry.scope);
    if (!response?.confirmed) throw Object.assign(new Error('Подтверждение не получено.'), { uncertain:true });
    completePendingSend(key, entry);
  } catch (error) {
    if (error?.localRejected) {
      // No frame/upload was started for this local rejection. Unlock editing
      // without discarding files, quote, text or creating a false uncertain ACK.
      updatePendingSend(key, entry, {status:'error'});
      deferPendingSend(key, entry);
      sendError.value = error.message;
      return;
    }
    const retryUnsafe = Boolean(error?.retryUnsafe);
    updatePendingSend(key, entry, {
      status: error?.uncertain || retryUnsafe ? 'uncertain' : 'error',
      retryUnsafe, mode: retryUnsafe ? 'encrypted' : 'plaintext',
    });
    // The canonical row may already have arrived before a transport error.
    const ids = retryUnsafe ? entry.payload.attachmentFrontIds : [entry.payload.frontId];
    if (ids.every(id => props.deliveryMessages.some(row => isCanonicalDelivery(row, entry.scope, id)))) completePendingSend(key, entry);
  } finally { sending.value = false; }
};
const deferSend = () => {
  const entry = readPendingSend(key);
  if (!entry || entry.status === 'sending') return;
  // Do not automatically replay an uncertain encrypted operation. A user
  // who checked the history may release the composer, without sending.
  if (window.confirm('Сообщение могло быть доставлено. Проверьте историю разговора перед новой отправкой. Снять ожидание без повтора?')) deferPendingSend(key, entry);
};
const retryPending = () => {
  const entry = readPendingSend(key);
  if (entry && !entry.retryUnsafe && entry.status !== 'sending') return submitPending(entry, true);
};
// The bubble is not a second sender while this composer owns its package.
const retryFrontId = frontId => {
  const entry = readPendingSend(key);
  if (!entry || entry.payload.frontId !== frontId) return false;
  if (!entry.retryUnsafe && entry.status !== 'sending') void retryPending();
  return true;
};
defineExpose({ setReply, focusInput, retryFrontId });
const prepareMessage = async () => {
  if (props.isDisabled || sending.value || filesPreparing.value || readPendingSend(key) || (!messageInput.value.trim() && !selectedFiles.value.length && !recordedMedia.value)) return;
  // Capture the original content before asynchronous file conversion, and do
  // not read mutable controls again to determine the submitted identity.
  const snapshot = { text:messageInput.value, files:recordedMedia.value ? [] : selectedFiles.value.slice(), reply:replyTo.value, replyVersion, recording:recordedMedia.value, attachmentErrorVersion };
  const revision = readDraftRevision(key);
  sending.value = true;
  sendError.value = '';
  try {
    if (snapshot.recording && snapshot.recording.blob.size > MAX_CHAT_FILE_BYTES) {
      throw Object.assign(new Error('Запись превышает допустимый размер 10 МБ. Запишите более короткое сообщение.'),{localRejected:true});
    }
    const type = determineContentType(snapshot);
    const files = await Promise.all(snapshot.files.map(async file => ({ url:await fileAsDataUrl(file),name:file.name,type:file.type,size:file.size })));
    const recording = snapshot.recording;
    const media_metadata = { files };
    if (recording) {
      const recorded = await fileAsDataUrl(recording.blob);
      media_metadata.files = [{ url:recorded,name:recording.kind === 'video' ? 'video-message.webm' : 'voice-message.webm',type:recording.blob.type,size:recording.blob.size,duration:recording.duration,waveform:recording.waveform }];
      if (type === 'voice') media_metadata.voice = recorded;
      media_metadata.duration = recording.duration;
      media_metadata.waveform = recording.waveform;
      media_metadata.transcription = { status:'pending',text:'' };
    } else if (type === 'video' || type === 'audio') {
      media_metadata.transcription = { status:'pending',text:'' };
    }
    if (!mounted || generation !== readDraftGeneration()) return;
    const frontId = uuidv4();
    const payload = {
      frontId, content:snapshot.text.trim(),content_type:type,media_metadata,reply_to_uid:snapshot.reply?.uid || null,
      attachmentFrontIds: Array.from({ length:Math.max(1, media_metadata.files.length) }, (_, index) => index ? uuidv4() : frontId),
    };
    const [, , surface, target] = JSON.parse(key || '[]');
    const scope = { surface, target, senderUid:props.senderUid };
    props.validateMessage?.(payload,scope);
    const entry = { snapshot, revision, payload, scope, status:'sending' };
    if (!startPendingSend(key, entry, generation)) throw new Error('Слишком много неподтверждённых сообщений. Черновик сохранён.');
    sending.value = false;
    await submitPending(entry);
  } catch (error) {
    sendError.value = error?.localRejected ? error.message : 'Не удалось подготовить сообщение. Черновик сохранён.';
  } finally { sending.value = false; }
};

onUnmounted(() => { mounted = false; unsubscribePending(); if (isRecording.value) cancelRecording(); else teardownCapture(); clearRecording(); });
</script>

<style scoped>
.composer { position:relative; display:grid; gap:.35rem; width:100%; padding:.45rem .65rem; border-top:1px solid var(--ui-border); background:var(--ui-surface); }
.composer__bar { display:flex; flex-flow:row nowrap; align-items:center; gap:.25rem; min-height:44px; }
.composer__bar input { flex:1 1 0; width:0; min-width:0; height:44px; padding:0 .8rem; border:1px solid var(--ui-border-strong); border-radius:999px; background:var(--ui-surface-soft); color:var(--ui-text); }
.icon-btn { width:44px; min-width:44px; height:44px; display:grid; place-items:center; flex:0 0 44px; border:0; border-radius:50%; background:transparent; color:var(--ui-text-muted); cursor:pointer; }
.icon-btn:hover,.icon-btn.active { background:var(--ui-surface-muted); color:var(--ui-primary); }.icon-btn.primary{background:var(--ui-primary);color:var(--ui-primary-contrast)}.icon-btn.danger{color:var(--ui-danger)}.icon-btn:disabled{opacity:.45;cursor:not-allowed}
.composer__reply { display:flex; align-items:center; gap:.5rem; padding:.35rem .55rem; border-left:3px solid var(--ui-primary); border-radius:0 8px 8px 0; background:var(--ui-surface-muted); }.composer__reply>div{display:grid;min-width:0;flex:1}.composer__reply strong{font-size:.7rem;color:var(--ui-primary)}.composer__reply span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.76rem;color:var(--ui-text-muted)}.composer__reply button{min-width:44px;min-height:44px;border:0;background:transparent;color:var(--ui-text-muted);cursor:pointer}
.composer__files{display:flex;gap:.35rem;overflow-x:auto;padding-bottom:.1rem}.composer-file{display:flex;align-items:center;gap:.35rem;min-width:130px;max-width:210px;padding:.3rem .4rem;border:1px solid var(--ui-border);border-radius:10px;background:var(--ui-surface-soft);font-size:.72rem}.composer-file img{width:28px;height:28px;border-radius:6px;object-fit:cover}.composer-file span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.composer-file button{min-width:44px;min-height:44px;border:0;background:transparent;color:var(--ui-text-muted);cursor:pointer}
.recorder{display:flex;align-items:center;gap:.5rem;min-height:44px;padding:0 .25rem}.recorder__dot{width:9px;height:9px;border-radius:50%;background:var(--ui-danger);animation:pulse 1s infinite}.recorder strong{font-size:.8rem}.recorder__time{font-size:.75rem;font-variant-numeric:tabular-nums;color:var(--ui-text-muted)}.recorder__level{height:5px;flex:1;overflow:hidden;border-radius:999px;background:var(--ui-surface-muted)}.recorder__level span{display:block;height:100%;background:var(--ui-primary);transition:width 100ms linear}
.recorded-preview{display:flex;align-items:center;gap:.5rem;min-width:0}.recorded-preview>:first-child{flex:1;min-width:0}.recorded-preview__actions{display:flex;gap:.2rem}.composer__disabled{margin:0;color:var(--ui-danger);font-size:.7rem}.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}.disabled{opacity:.78}
.composer__delivery{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;font-size:.78rem;color:var(--ui-text-muted)}.composer__delivery>span{flex:1;min-width:0}.composer__delivery button{min-height:44px;border:1px solid var(--ui-border-strong);border-radius:10px;background:var(--ui-surface);color:var(--ui-primary);padding:.15rem .5rem;font:inherit;cursor:pointer}.composer__error{margin:0;color:var(--ui-danger);font-size:.78rem}
@keyframes pulse{50%{opacity:.35;transform:scale(.82)}}
@media(max-width:680px){.composer{padding:.32rem .45rem;gap:.25rem}.composer__bar{min-height:44px;gap:.15rem}.composer__bar input{height:44px;font-size:16px;padding:0 .7rem}.recorded-preview{gap:.3rem}.composer__files{margin-inline:-.1rem}}
</style>