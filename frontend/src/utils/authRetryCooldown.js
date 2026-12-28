import { onUnmounted, ref, watch } from 'vue';
import { retryAfterMilliseconds } from './registrationValidation';

// In-memory across Login / Registration route recreation; no password storage.
const retryDeadline = ref(0);
const remainingMillis = () => Math.max(0, retryDeadline.value - performance.now());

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
        // A request may finish after its form was unmounted. Publish only the
        // deadline; the currently mounted form owns its own display timer.
        retryDeadline.value = Math.max(retryDeadline.value, performance.now() + retryAfterMilliseconds(header));
    };
    ensureTimer();
    const stopWatching = watch(retryDeadline, ensureTimer, { flush: 'sync' });
    onUnmounted(() => {
        stopWatching();
        stop();
    });
    return { retrySeconds, startRetryCooldown, isRetryBlocked: () => remainingMillis() > 0 };
};
