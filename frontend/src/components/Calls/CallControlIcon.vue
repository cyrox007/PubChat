<template>
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
    <template v-if="name === 'phone' || name === 'hangup'">
      <path v-if="name === 'phone'" d="M6 3 9 7 7 10c1.5 3 3.5 5 6.5 6.5l3-2 4 3c.7.5.7 1.5.2 2.2l-1.4 1.5C18 22.4 11.8 20.6 7.1 15.9 2.4 11.2.7 5 2.1 4l1.5-1.4c.7-.6 1.7-.5 2.4.4Z"/>
      <path v-else d="M3 15c-1-1.7-1.1-3.1.2-4.4C7.1 6.7 16.9 6.7 20.8 10.6c1.3 1.3 1.2 2.7.2 4.4l-1 1.6-5-1.9v-3c-2-.5-4-.5-6 0v3l-5 1.9Z"/>
    </template>
    <template v-else-if="name === 'video' || name === 'video-off'">
      <rect x="3" y="6" width="12" height="12" rx="2"/><path d="m15 10 6-3v10l-6-3"/>
      <path v-if="name === 'video-off'" d="M3 3 21 21" stroke-width="2.5"/>
    </template>
    <template v-else-if="name === 'mic' || name === 'mic-off'">
      <rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M9 22h6"/>
      <path v-if="name === 'mic-off'" d="M3 3 21 21" stroke-width="2.5"/>
    </template>
    <template v-else-if="name === 'switch'">
      <path d="M3 7h4l2-3h6l2 3h4v13H3z"/><path d="M9 12a4 4 0 0 1 7 0m0-3v3h-3m2 3a4 4 0 0 1-7 0m0 3v-3h3"/>
    </template>
    <template v-else-if="name === 'shield'">
      <path d="m12 2 8 4v5c0 5-3 8-8 11-5-3-8-6-8-11V6Z"/><path d="M12 8v5m0 3h.01"/>
    </template>
  </svg>
</template>
<script setup>
defineProps({ name: { type: String, required: true } });
</script>
