<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';

const props = defineProps({
    allowPrompt: { type: Boolean, default: true },
    inline: { type: Boolean, default: false },
});
const installEvent = ref(null);
const dismissed = ref(false);
const installed = ref(false);
const manual = ref(false);
const standaloneQuery = window.matchMedia?.('(display-mode: standalone)');
const isStandalone = () => standaloneQuery?.matches || window.navigator.standalone === true;
const standalone = ref(isStandalone());
const isIosSafari = () => {
    const { userAgent, platform, maxTouchPoints } = navigator;
    const ios = /iPhone|iPad|iPod/.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1);
    return ios && /Safari/.test(userAgent) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(userAgent);
};
const iosManual = ref(isIosSafari());
const storageKey = 'pubchat:pwa-install-dismissed';
const canInstall = computed(() => props.allowPrompt && !dismissed.value && !installed.value
    && !standalone.value && (Boolean(installEvent.value) || iosManual.value));
const updateStandalone = () => { standalone.value = isStandalone(); };
const handleBeforeInstall = (event) => {
    event.preventDefault();
    if (!dismissed.value) installEvent.value = event;
};
const handleInstalled = () => {
    installed.value = true;
    installEvent.value = null;
};
const install = async () => {
    const event = installEvent.value;
    if (!event) { manual.value = !manual.value; return; }
    try {
        await event.prompt();
        const choice = await event.userChoice;
        if (choice?.outcome === 'accepted') installed.value = true;
    } catch { /* The browser may have revoked the prompt. */ }
    finally { installEvent.value = null; }
};
const dismiss = () => {
    dismissed.value = true;
    try { (iosManual.value ? localStorage : sessionStorage).setItem(storageKey, '1'); } catch {}
};
onMounted(() => {
    try { dismissed.value = (iosManual.value ? localStorage : sessionStorage).getItem(storageKey) === '1'; } catch {}
    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleInstalled);
    window.addEventListener('pageshow', updateStandalone);
    standaloneQuery?.addEventListener?.('change', updateStandalone);
});
onUnmounted(() => {
    window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
    window.removeEventListener('appinstalled', handleInstalled);
    window.removeEventListener('pageshow', updateStandalone);
    standaloneQuery?.removeEventListener?.('change', updateStandalone);
});
</script>

<template>
	<aside v-if="canInstall" class="install-prompt" :class="{ 'install-prompt--inline': inline }" role="region" aria-labelledby="pubchat-install-title">
		<div class="install-prompt__icon" aria-hidden="true"><i class="fas fa-mobile-screen-button"></i></div>
		<div class="install-prompt__copy">
			<strong id="pubchat-install-title">PubChat можно установить</strong>
			<span>Откроется как отдельное приложение, без лишней вкладки браузера.</span>
			<span v-if="manual" role="status">В Safari нажмите «Поделиться» → «На экран Домой» → «Добавить».</span>
		</div>
		<div class="install-prompt__actions">
			<button class="ui-button" type="button" @click="install">{{ installEvent ? 'Установить' : 'Как установить' }}</button>
			<button class="ui-button ui-button--ghost" type="button" @click="dismiss">Не сейчас</button>
		</div>
	</aside>
</template>

<style scoped>
.install-prompt {
	position: fixed;
	right: var(--ui-space-4);
	bottom: var(--ui-space-4);
	z-index: 950;
	width: min(26rem, calc(100vw - 2rem));
	display: grid;
	grid-template-columns: auto 1fr;
	gap: var(--ui-space-3);
	padding: var(--ui-space-4);
	border: 1px solid var(--ui-border);
	border-radius: var(--ui-radius-lg);
	background: var(--ui-surface-raised);
	box-shadow: var(--ui-shadow-lg);
}
.install-prompt__icon {
	width: 2.6rem;
	height: 2.6rem;
	display: grid;
	place-items: center;
	border-radius: var(--ui-radius-md);
	background: var(--ui-primary-soft);
	color: var(--ui-primary);
}
.install-prompt__copy { min-width: 0; display: grid; gap: .2rem; }
.install-prompt__copy strong { font-size: var(--ui-text-sm); }
.install-prompt__copy span { color: var(--ui-text-muted); font-size: var(--ui-text-xs); line-height: 1.45; }
.install-prompt__actions {
	grid-column: 1 / -1;
	display: flex;
	justify-content: flex-end;
	gap: var(--ui-space-2);
}
.ui-button--ghost { border: 1px solid var(--ui-border); background: transparent; color: var(--ui-text-muted); }
@media (max-width: 720px) {
	.install-prompt { right: .6rem; bottom: calc(5.35rem + env(safe-area-inset-bottom)); width: calc(100vw - 1.2rem); }
	.install-prompt__actions { display: grid; grid-template-columns: 1fr 1fr; }
}
/* Guest authentication must never require dismissing an installation
   promotion to reach an input, link, or submit button. Keep it in the
   document flow after the form, including short viewports and text zoom. */
.install-prompt.install-prompt--inline {
	position: static;
	z-index: auto;
	flex: 0 0 auto;
	margin: var(--ui-space-2) auto var(--ui-space-4);
	width: min(26rem, calc(100% - 1.2rem));
	box-sizing: border-box;
}
</style>
