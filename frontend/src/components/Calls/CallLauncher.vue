<template>
  <div v-if="visible" class="call-launcher" aria-label="Звонок в текущем диалоге">
    <button type="button" title="Аудиозвонок" aria-label="Аудиозвонок" @click="startCall('audio')"><CallControlIcon name="phone" /></button>
    <button type="button" title="Видеозвонок" aria-label="Видеозвонок" @click="startCall('video')"><CallControlIcon name="video" /></button>
  </div>
</template>
<script setup>
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useStore } from 'vuex';
import { useWebRtcCall } from '@/calls/useWebRtcCall';
import CallControlIcon from '@/components/Calls/CallControlIcon.vue';
const store = useStore();
const route = useRoute();
const call = useWebRtcCall();
const activeDialog = computed(() => store.getters['messenger/getActiveDialog']);
const visible = computed(() => Boolean(store.getters.isAuth && activeDialog.value && route.name === 'messenger' && ['idle','ended'].includes(call.state.phase)));
// Reuse existing singleton and authorization/security checks. This header
// component never connects/disconnects the signalling session itself.
const startCall = async mode => {
  if (!visible.value) return;
  if (call.state.phase === 'ended') call.dismiss();
  try { await call.start({ uid: activeDialog.value }, mode); } catch (_) {}
};
</script>
<style scoped>
.call-launcher {display:flex;flex:0 0 auto;align-items:center;gap:2px;margin-inline-start:auto}
.call-launcher button {width:44px;height:44px;display:grid;place-items:center;border:0;border-radius:12px;background:transparent;color:var(--ui-primary);cursor:pointer}
.call-launcher svg{width:22px;height:22px}
.call-launcher button:hover,.call-launcher button:focus-visible {background:var(--ui-primary-soft)}
</style>
