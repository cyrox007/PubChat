<template>
  <Teleport to="body">
    <Transition name="call-overlay">
      <dialog v-if="visible" ref="dialog" class="call-overlay" aria-modal="true" :aria-label="title" @cancel.prevent="cancelDialog" @keydown.esc.stop.prevent="cancelDialog" @keydown.tab="containTab" @close="handleNativeClose">
        <div class="call-card" :class="{ 'call-card--video': videoVisible }">
          <div v-if="videoVisible" class="call-video">
            <video ref="remoteVideo" class="call-video__remote" autoplay playsinline></video>
            <video ref="localVideo" class="call-video__local" autoplay playsinline muted></video>
          </div>
          <div class="call-copy">
            <div v-if="!videoVisible" class="call-avatar" aria-hidden="true">{{ avatarLetter }}</div>
            <span class="call-state" role="status">{{ statusLabel }}</span>
            <h2 ref="heading" tabindex="-1">{{ peerName }}</h2>
            <p>{{ call.state.mode === 'video' ? 'Видеозвонок' : 'Аудиозвонок' }}</p>
            <div v-if="call.state.mediaSecurity" class="call-security" :class="{ 'call-security--warning': !call.state.verifiedApplicationE2ee }">
              <CallControlIcon name="shield" />
              <div><strong>{{ securityLabel }}</strong><small>{{ identitySecurityLabel }}</small></div>
            </div>
            <p v-if="call.state.error" class="call-error" role="alert">{{ call.state.error }}</p>
          </div>
          <div v-if="call.state.phase === 'incoming'" class="call-actions call-actions--incoming">
            <button type="button" class="call-action call-action--decline" aria-label="Отклонить" @click="call.decline()"><span class="call-action__icon"><CallControlIcon name="hangup" /></span><span>Отклонить</span></button>
            <button type="button" class="call-action call-action--accept" aria-label="Принять" @click="call.accept()"><span class="call-action__icon"><CallControlIcon :name="call.state.mode === 'video' ? 'video' : 'phone'" /></span><span>Принять</span></button>
          </div>
          <div v-else-if="['outgoing','connecting','active'].includes(call.state.phase)" class="call-actions">
            <button type="button" class="call-action" :class="{ active: call.state.muted }" :aria-pressed="call.state.muted" :aria-label="call.state.muted ? 'Включить микрофон' : 'Выключить микрофон'" @click="call.toggleMute()"><span class="call-action__icon"><CallControlIcon :name="call.state.muted ? 'mic-off' : 'mic'" /></span><span>Микрофон</span></button>
            <button v-if="call.state.mode === 'video'" type="button" class="call-action" :class="{ active: !call.state.cameraEnabled }" :aria-pressed="!call.state.cameraEnabled" :aria-label="call.state.cameraEnabled ? 'Выключить камеру' : 'Включить камеру'" @click="call.toggleCamera()"><span class="call-action__icon"><CallControlIcon :name="call.state.cameraEnabled ? 'video' : 'video-off'" /></span><span>Камера</span></button>
            <button v-if="call.state.mode === 'video'" type="button" class="call-action" aria-label="Переключить камеру" @click="call.switchCamera()"><span class="call-action__icon"><CallControlIcon name="switch" /></span><span>Сменить</span></button>
            <button type="button" class="call-action call-action--decline" aria-label="Завершить звонок" @click="call.end()"><span class="call-action__icon"><CallControlIcon name="hangup" /></span><span>Завершить</span></button>
          </div>
          <div v-else-if="['ended','error'].includes(call.state.phase)" class="call-actions">
            <button type="button" class="call-dismiss" @click="call.dismiss()">Закрыть</button>
          </div>
        </div>
      </dialog>
    </Transition>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useStore } from 'vuex';
import { useWebRtcCall } from '@/calls/useWebRtcCall';
import CallControlIcon from '@/components/Calls/CallControlIcon.vue';

const call = useWebRtcCall();
const store = useStore();
const remoteVideo = ref(null);
const localVideo = ref(null);
const dialog = ref(null);
const heading = ref(null);
let openedDialog = null;
let previousFocus = null;
const isAuthenticated = computed(() => Boolean(store.getters.isAuth));
const visible = computed(() => isAuthenticated.value && call.state.phase !== 'idle');
const videoVisible = computed(() => call.state.mode === 'video' && ['connecting','active'].includes(call.state.phase));
const peerName = computed(() => call.state.peer?.display_name || call.state.peer?.username || call.state.peer?.name || 'Участник PubChat');
const avatarLetter = computed(() => peerName.value.slice(0,1).toUpperCase());
const title = computed(() => `${call.state.mode === 'video' ? 'Видео' : 'Аудио'}звонок с ${peerName.value}`);
const statusLabel = computed(() => ({ outgoing:'Вызываем…',incoming:'Входящий звонок',connecting:'Соединяем…',active:'На связи',ended:'Звонок завершён',error:'Связь прервана' }[call.state.phase] || 'Звонок'));
const securityLabel = computed(() => call.state.iceTransportPolicy === 'relay'
  ? 'Защита медиатранспорта: WebRTC DTLS-SRTP · relay'
  : 'Защита медиатранспорта: WebRTC DTLS-SRTP');
const identitySecurityLabel = computed(() => {
  if (call.state.verifiedApplicationE2ee && call.state.deviceIdentityBound) return 'Идентичность устройства криптографически привязана к звонку';
  if (call.state.peerDirectoryContinuity === 'checked') return 'История E2EE-устройств проверена, но DTLS fingerprint ещё не привязан к device identity';
  if (call.state.peerDirectoryContinuity === 'plaintext') return 'Диалог обычный; signaling и идентичность звонка не имеют application-level E2EE';
  if (call.state.peerDirectoryContinuity === 'checking' || call.state.peerDirectoryContinuity === 'pending') return 'Проверяем состояние E2EE-устройств перед соединением';
  return 'Не verified E2EE: signaling участвует в установлении соединения';
});
const attachStreams = async () => { await nextTick(); if (remoteVideo.value && call.state.remoteStream && remoteVideo.value.srcObject !== call.state.remoteStream) remoteVideo.value.srcObject = call.state.remoteStream; if (localVideo.value && call.state.localStream && localVideo.value.srcObject !== call.state.localStream) localVideo.value.srcObject = call.state.localStream; };
const closeDialog = () => {
  if (openedDialog?.open) openedDialog.close();
  openedDialog = null;
  if (previousFocus?.isConnected && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
  previousFocus = null;
};
const containTab = event => {
  const controls = [...(dialog.value?.querySelectorAll('button:not([disabled])') || [])].filter(el => el.getClientRects().length);
  if (!controls.length) { event.preventDefault(); heading.value?.focus(); return; }
  const first = controls[0], last = controls[controls.length - 1];
  if (event.shiftKey && (document.activeElement === first || document.activeElement === heading.value)) {
    event.preventDefault(); last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault(); first.focus();
  }
};
const cancelDialog = () => {
  // Escape must never dismiss an active or incoming call silently.
  if (['ended', 'error'].includes(call.state.phase)) call.dismiss();
};
const handleNativeClose = async () => {
  // Some native close watchers cannot be cancelled after repeated dismissals.
  // Never hide an ongoing call without an explicit decline/end action.
  await nextTick();
  if (visible.value && dialog.value && !dialog.value.open) {
    if (['ended', 'error'].includes(call.state.phase)) { call.dismiss(); return; }
    dialog.value.showModal();
    heading.value?.focus({ preventScroll: true });
  }
};
watch(visible, async value => {
  if (!value) { closeDialog(); return; }
  await nextTick();
  if (!visible.value || !dialog.value || dialog.value.open) return;
  previousFocus = document.activeElement;
  openedDialog = dialog.value;
  openedDialog.showModal();
  heading.value?.focus({ preventScroll: true });
}, { flush: 'post' });
watch(() => call.state.phase, async () => {
  await nextTick();
  if (dialog.value?.open && !dialog.value.contains(document.activeElement)) heading.value?.focus({ preventScroll: true });
});
watch(() => [call.state.phase, call.state.localStream, call.state.remoteStream], attachStreams, { deep:false });
watch(isAuthenticated, (value) => { if (value) call.connect().catch(() => {}); else call.disconnect(); });
onMounted(() => { if (isAuthenticated.value) call.connect().catch(() => {}); });
onBeforeUnmount(() => { closeDialog(); call.disconnect(); });
</script>

<style scoped>
.call-overlay{position:fixed;inset:0;z-index:2500;margin:0;padding:1rem;width:100%;height:100%;max-width:none;max-height:none;border:0;box-sizing:border-box;background:transparent;color:var(--ui-text);overflow:auto;overscroll-behavior:contain}
.call-overlay[open]{display:grid;place-items:center}
.call-overlay::backdrop{background:rgba(9,10,11,.72);backdrop-filter:blur(12px)}
.call-card{position:relative;width:min(100%,420px);min-height:min(420px,100%);max-height:100%;display:flex;flex-direction:column;gap:1.5rem;justify-content:center;overflow:auto;padding:1.4rem;border:1px solid var(--ui-border);border-radius:24px;background:var(--ui-surface-raised);box-shadow:var(--ui-shadow-lg);color:var(--ui-text);box-sizing:border-box}
.call-card--video{width:min(100%,780px);min-height:min(76dvh,650px);background:#111936;color:#f4f6ff;justify-content:flex-end}
.call-video{position:absolute;inset:0;background:#111936;pointer-events:none}.call-video__remote{width:100%;height:100%;object-fit:cover}.call-video__local{position:absolute;right:1rem;top:1rem;width:min(28%,150px);aspect-ratio:3/4;object-fit:cover;border:1px solid rgba(255,255,255,.3);border-radius:16px;background:#222;box-shadow:0 8px 24px rgba(0,0,0,.35)}
.call-copy{position:relative;z-index:1;display:grid;justify-items:center;text-align:center;min-width:0;gap:.6rem}
.call-card--video .call-copy{margin-top:auto;padding:2rem .5rem .5rem;background:#191f35;border-radius:16px}
.call-avatar{width:92px;height:92px;display:grid;place-items:center;margin-bottom:.4rem;border-radius:50%;background:var(--ui-primary-soft);color:var(--ui-primary);font-size:2.4rem;font-weight:800;border:2px solid color-mix(in srgb,var(--ui-primary) 24%,var(--ui-border));box-shadow:0 0 0 8px color-mix(in srgb,var(--ui-primary) 9%,transparent)}
.call-state{font-size:.85rem;font-weight:700;color:var(--ui-primary);padding:.34rem .75rem;background:var(--ui-primary-soft);border-radius:999px}
.call-card--video .call-state{color:#fff;background:#3421a4}
.call-copy h2{margin:0;font-size:clamp(1.25rem,5vw,1.65rem);line-height:1.2;overflow-wrap:anywhere;max-width:100%}
.call-copy h2:focus{outline:none}
.call-copy>p{margin:0;font-size:var(--ui-text-sm);color:var(--ui-text-muted)}
.call-card--video .call-copy>p{color:#dfe4f6}
.call-security{display:flex;align-items:flex-start;gap:.5rem;width:min(100%,360px);padding:.65rem .75rem;border:1px solid color-mix(in srgb,var(--ui-success) 35%,var(--ui-border));border-radius:12px;background:color-mix(in srgb,var(--ui-success) 7%,transparent);font-size:.8rem;text-align:left}
.call-security svg{width:18px;height:18px;flex:0 0 18px}
.call-security--warning{border-color:color-mix(in srgb,var(--ui-warning) 52%,var(--ui-border));background:color-mix(in srgb,var(--ui-warning) 7%,var(--ui-surface))}
.call-card--video .call-security{color:#f4f6ff;background:#191f35;border-color:#a5aed0}
.call-security>div{display:grid;min-width:0;gap:.2rem;overflow-wrap:anywhere}.call-security strong{font-size:.82rem}.call-security small{font-size:.75rem;line-height:1.4;color:inherit}
.call-error{color:var(--ui-danger)!important}
.call-actions{position:relative;z-index:2;display:flex;justify-content:center;align-items:start;gap:.5rem;flex-wrap:wrap}
.call-card--video .call-actions{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr) minmax(0,.9fr) minmax(0,1.1fr);align-items:stretch;width:min(100%,360px);align-self:center;padding:.5rem .25rem;box-sizing:border-box;border-radius:16px;background:#191f35;color:#f4f6ff}
.call-card--video .call-action{min-width:0;padding:0}
.call-action{min-width:64px;min-height:76px;display:grid;justify-items:center;align-content:start;gap:.45rem;border:0;border-radius:12px;background:transparent;color:inherit;font-size:.75rem;font-weight:650;line-height:1.2;text-align:center;cursor:pointer;padding:0 .15rem;overflow-wrap:anywhere}
.call-action__icon{width:54px;height:54px;display:grid;place-items:center;border-radius:50%;background:var(--ui-surface-muted);color:inherit}
.call-action svg{width:25px;height:25px}
.call-card--video .call-action__icon{background:#30384d;color:#f4f6ff}
.call-action.active .call-action__icon{background:var(--ui-warning-soft);color:#684000}
.call-action--decline .call-action__icon{background:#ce2847;color:#fff}.call-action--accept .call-action__icon{background:#087e51;color:#fff}
.call-actions--incoming{gap:2.5rem}
.call-dismiss{min-width:120px;min-height:44px;padding:.65rem 1.1rem;border:1px solid var(--ui-border);border-radius:var(--ui-radius-md);background:var(--ui-surface);color:var(--ui-text);cursor:pointer;font-weight:700}
.call-action:focus-visible,.call-dismiss:focus-visible{outline:3px solid var(--ui-primary);outline-offset:4px}
.call-card--video .call-action:focus-visible{outline-color:#a5aed0}
.call-overlay-enter-active,.call-overlay-leave-active{transition:opacity .18s ease}.call-overlay-enter-from,.call-overlay-leave-to{opacity:0}
@media(max-width:680px){
  .call-overlay{padding:0}
  .call-card{width:100%;min-height:100dvh;max-height:none;border:0;border-radius:0;padding:calc(1rem + env(safe-area-inset-top)) 1rem calc(1.25rem + env(safe-area-inset-bottom));justify-content:space-between}
  .call-copy{margin:auto 0}
  .call-card--video{min-height:100dvh;justify-content:flex-end}
  .call-card--video .call-copy{margin-top:auto;margin-bottom:0}
  .call-video__local{top:calc(.8rem + env(safe-area-inset-top));right:.8rem;width:28%;border-radius:12px}
  .call-actions{gap:.35rem}.call-actions--incoming{gap:2rem}
  .call-action{min-width:min(64px,22vw)}
}
@media(max-height:520px) and (orientation:landscape){.call-card{min-height:100%;gap:.8rem}.call-avatar{width:54px;height:54px;font-size:1.5rem;margin-bottom:0}.call-copy{gap:.3rem}.call-card--video .call-copy{padding:.35rem}}
@media(prefers-reduced-motion:reduce){.call-overlay-enter-active,.call-overlay-leave-active{transition:none}}
</style>
