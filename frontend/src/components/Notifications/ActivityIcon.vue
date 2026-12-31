<template>
    <!-- Local outline symbols: Activity must remain legible without optional CDN icon fonts. -->
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
        <template v-if="name === 'reply'"><path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/><path d="M8 9h8m-8 4h5"/></template>
        <template v-else-if="name === 'calendar'"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 4h2m4 0h2"/></template>
        <template v-else-if="name === 'birthday'"><path d="M4 13h16v8H4zM3 17c3-3 5 3 9 0s6 1 9 0M9 13V9m6 4V9m-3-1V4M9 6l0-1m6 1V5"/></template>
        <template v-else-if="name === 'mail'"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/></template>
        <template v-else-if="name === 'sound'"><path d="M3 9h4l5-4v14l-5-4H3zm13-1a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/></template>
        <template v-else-if="name === 'settings'"><path d="M4 7h16M4 12h16M4 17h16"/><circle cx="8" cy="7" r="2" fill="var(--ui-surface)"/><circle cx="16" cy="12" r="2" fill="var(--ui-surface)"/><circle cx="10" cy="17" r="2" fill="var(--ui-surface)"/></template>
        <template v-else-if="name === 'chevron'"><path d="m9 6 6 6-6 6"/></template>
        <template v-else-if="name === 'refresh'"><path d="M20 11a8 8 0 1 0-2 6m2-11v5h-5"/></template>
        <template v-else><path d="M5 10a7 7 0 0 1 14 0c0 5 2 6 2 7H3c0-1 2-2 2-7Zm5 10a2 2 0 0 0 4 0"/></template>
    </svg>
</template>
<script setup>
defineProps({ name: { type: String, default: 'bell' } });
</script>
<style scoped>
svg { width: 1.25rem; height: 1.25rem; flex: 0 0 auto; }
</style>
