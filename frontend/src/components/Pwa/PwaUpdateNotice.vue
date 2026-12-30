<script setup>
import { onMounted, onUnmounted, ref } from 'vue';

const updateReady = ref(false);

const showUpdate = () => {
	updateReady.value = true;
};

const reload = () => {
	window.location.reload();
};

const dismiss = () => {
	updateReady.value = false;
};

onMounted(() => window.addEventListener('pubchat:app-update-ready', showUpdate));
onUnmounted(() => window.removeEventListener('pubchat:app-update-ready', showUpdate));
</script>

<template>
	<div v-if="updateReady" class="update-notice" role="status" aria-live="polite" aria-atomic="true">
		<div>
			<strong>Доступно обновление PubChat</strong>
			<span>Обновите приложение после отправки черновика.</span>
		</div>
		<div class="update-notice__actions">
			<button class="ui-button" type="button" @click="reload">Обновить</button>
			<button class="update-notice__dismiss" type="button" aria-label="Скрыть уведомление об обновлении" @click="dismiss">
				<i class="fas fa-xmark" aria-hidden="true"></i>
			</button>
		</div>
	</div>
</template>

<style scoped>
.update-notice {
	/* Reserve actual space above routed content, never cover its controls. */
	flex: 0 0 auto;
	box-sizing: border-box;
	width: min(38rem, calc(100% - 1rem));
	margin: var(--ui-space-2) auto;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--ui-space-3);
	padding: var(--ui-space-3) var(--ui-space-4);
	border: 1px solid var(--ui-border);
	border-radius: var(--ui-radius-lg);
	background: var(--ui-surface-raised);
	box-shadow: var(--ui-shadow-lg);
}
.update-notice > div:first-child { min-width: 0; display: grid; gap: .15rem; }
.update-notice strong { font-size: var(--ui-text-sm); }
.update-notice span { color: var(--ui-text-muted); font-size: var(--ui-text-xs); }
.update-notice__actions { flex: 0 0 auto; display: flex; align-items: center; gap: var(--ui-space-2); }
.update-notice__actions .ui-button { min-height: 44px; }
.update-notice__dismiss { width: 44px; height: 44px; border: 0; border-radius: 50%; background: transparent; color: var(--ui-text-muted); cursor: pointer; }
.update-notice__dismiss:hover { background: var(--ui-surface-muted); }
.update-notice__dismiss:focus-visible { outline: none; box-shadow: var(--ui-focus-ring); }
@media (max-width: 720px) {
	.update-notice { width: 100%; margin: 0 auto; gap: .5rem; padding: .35rem .5rem; border-inline: 0; border-radius: 0; box-shadow: none; }
	.update-notice__actions { gap: .25rem; }
	.update-notice__actions .ui-button { padding-inline: .65rem; }
}
</style>
