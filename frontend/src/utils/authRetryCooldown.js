import { onUnmounted, ref } from 'vue';
import { retryAfterMilliseconds } from './registrationValidation';

export const useAuthRetryCooldown = () => {
    const retrySeconds = ref(0);
    let timer = null;
    const stop = () => {
        if (timer !== null) clearInterval(timer);
        timer = null;
    };
    const startRetryCooldown = header => {
        stop();
        const until = Date.now() + retryAfterMilliseconds(header);
        const refresh = () => {
            retrySeconds.value = Math.max(0, Math.ceil((until - Date.now()) / 1000));
            if (!retrySeconds.value) stop();
        };
        timer = setInterval(refresh, 250);
        refresh();
    };
    onUnmounted(stop);
    return { retrySeconds, startRetryCooldown };
};
