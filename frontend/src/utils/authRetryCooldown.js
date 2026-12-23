import { onUnmounted, ref } from 'vue';
import { retryAfterMilliseconds } from './registrationValidation';

// In-memory across Login / Registration route recreation; no password storage.
let retryDeadline = 0;
const remainingMillis = () => Math.max(0, retryDeadline - performance.now());

export const useAuthRetryCooldown = () => {
    const retrySeconds = ref(Math.ceil(remainingMillis() / 1000));
    let timer = null;
    const stop = () => {
        if (timer !== null) clearInterval(timer);
        timer = null;
    };
    const refresh = () => {
        retrySeconds.value = Math.ceil(remainingMillis() / 1000);
        if (!retrySeconds.value) stop();
    };
    const ensureTimer = () => {
        if (timer === null && remainingMillis() > 0) timer = setInterval(refresh, 250);
        refresh();
    };
    const startRetryCooldown = header => {
        retryDeadline = Math.max(retryDeadline, performance.now() + retryAfterMilliseconds(header));
        ensureTimer();
    };
    ensureTimer();
    onUnmounted(stop);
    return { retrySeconds, startRetryCooldown, isRetryBlocked: () => remainingMillis() > 0 };
};
