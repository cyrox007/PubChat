import axios from "axios";
import store from "@/stores";
import { clearAccessToken, getAccessToken, setAccessToken, isSessionMutationContextCurrent, getSessionMutationAbortSignal } from "@/API/session";
import { AUTH_DEVICE_HEADER, getAuthDeviceId } from '@/API/authDevice';

export const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '');
const CSRF_HEADER_NAME = 'X-CSRF-Token';
const UNSAFE_METHODS = new Set(['post', 'put', 'patch', 'delete']);

const $api = axios.create({
    withCredentials: true,
    timeout: 15000,
    baseURL: API_BASE_URL,
});

let csrfToken = null;
let csrfPromise = null;
let isRefreshing = false;
let failedQueue = [];

const normalizeAvatarUrl = (value) => {
    if (!value || typeof value !== 'string') return value;
    if (/^(https?:|blob:|data:)/i.test(value)) return value;
    const path = value.startsWith('/') ? value : `/${value}`;
    return `${window.location.origin}${path}`;
};

const normalizePublicAssetFields = (value) => {
    if (Array.isArray(value)) return value.map((item) => normalizePublicAssetFields(item));
    // Normalize only JSON records. Encrypted attachment downloads arrive
    // as ArrayBuffer and must retain their exact ciphertext bytes.
    if (!value || Object.prototype.toString.call(value) !== '[object Object]') return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
            key,
            key === 'avatar' ? normalizeAvatarUrl(child) : normalizePublicAssetFields(child),
        ]),
    );
};

export const clearCsrfToken = () => {
    csrfToken = null;
};

export const ensureCsrfToken = async (force = false) => {
    if (!force && csrfToken) return csrfToken;
    if (!force && csrfPromise) return csrfPromise;

    csrfPromise = axios.get(`${API_BASE_URL}/csrf/get`, {
        withCredentials: true,
        headers: { 'Cache-Control': 'no-cache', [AUTH_DEVICE_HEADER]: getAuthDeviceId() },
        timeout: 5000,
    }).then((response) => {
        const token = response.data?.csrf_token;
        if (!token || typeof token !== 'string') {
            throw new Error('CSRF bootstrap response did not include a token');
        }
        csrfToken = token;
        return token;
    }).finally(() => {
        csrfPromise = null;
    });

    return csrfPromise;
};

const clearSessionStorage = () => {
    clearAccessToken();
    clearCsrfToken();
    localStorage.removeItem('auth');
    localStorage.removeItem('user');
    localStorage.removeItem('identity');
    localStorage.removeItem('access_token');
};

const expireSession = () => {
    clearSessionStorage();
    store.dispatch('clearUser');
    window.dispatchEvent(new CustomEvent('pubchat:session-expired'));
};

// Only the explicitly bound session-management mutations are covered here;
// other API routes retain their existing refresh/CSRF behavior.
const ensureMutationContext = (request, accessToken = getAccessToken()) => {
    const context = request?.sessionMutationContext;
    if (context && !isSessionMutationContextCurrent(context, accessToken)) {
        throw new axios.CanceledError('Session changed before session-management mutation');
    }
};

const processQueue = (error = null, accessToken = null) => {
    failedQueue.forEach(({ resolve, reject, request }) => {
        if (error) {
            reject(error);
            return;
        }
        try {
            ensureMutationContext(request, accessToken);
            request.headers.Authorization = `Bearer ${accessToken}`;
            resolve($api(request));
        } catch (staleError) { reject(staleError); }
    });
    failedQueue = [];
};

$api.interceptors.request.use(async (requestConfig) => {
    const config = requestConfig;
    ensureMutationContext(config);
    const method = String(config.method || 'get').toLowerCase();
    config.headers = config.headers || {};
    config.headers[AUTH_DEVICE_HEADER] = getAuthDeviceId();

    if (UNSAFE_METHODS.has(method)) {
        const token = await ensureCsrfToken();
        config.headers[CSRF_HEADER_NAME] = token;
    }

    // The CSRF await is another boundary at which logout/login may have occurred.
    const accessToken = getAccessToken();
    ensureMutationContext(config, accessToken);
    if (accessToken) {
        config.headers.Authorization = `Bearer ${accessToken}`;
    }
    return config;
});

$api.interceptors.response.use(
    (response) => {
        ensureMutationContext(response.config);
        response.data = normalizePublicAssetFields(response.data);
        return response;
    },
    async (error) => {
        const originalRequest = error.config;
        // Reject a late result before applying restrictions, refreshing, or queuing retries.
        ensureMutationContext(originalRequest);
        const status = error.response?.status;
        const detail = error.response?.data?.detail;
        const isIdentityRefresh = originalRequest?.url?.includes('/identity/v2/refresh');
        const isIdentityLogin = originalRequest?.url?.includes('/identity/v2/login');
        const isCsrfFailure = status === 403 && typeof detail === 'string' && detail.includes('CSRF');
        const isAccountAccessRestriction = (
            status === 403
            && detail
            && typeof detail === 'object'
            && detail.error_type === 'account_access_restricted'
        );

        if (isAccountAccessRestriction) {
            store.commit('setAccessRestriction', detail.restriction || null);
            window.dispatchEvent(new CustomEvent('pubchat:account-access-restricted'));
            return Promise.reject(error);
        }

        if (isCsrfFailure && !originalRequest?._csrfRetry) {
            originalRequest._csrfRetry = true;
            try {
                const token = await ensureCsrfToken(true);
                ensureMutationContext(originalRequest);
                originalRequest.headers = originalRequest.headers || {};
                originalRequest.headers[CSRF_HEADER_NAME] = token;
                return $api(originalRequest);
            } catch (csrfError) {
                return Promise.reject(csrfError);
            }
        }

        if (status === 401 && !originalRequest?._isRetry && !isIdentityRefresh && !isIdentityLogin) {
            if (isRefreshing) {
                return new Promise((resolve, reject) => {
                    failedQueue.push({ resolve, reject, request: originalRequest });
                });
            }

            isRefreshing = true;
            originalRequest._isRetry = true;

            try {
                const csrf = await ensureCsrfToken(true);
                ensureMutationContext(originalRequest);
                const refreshResponse = await axios.post(
                    `${API_BASE_URL}/identity/v2/refresh`,
                    {},
                    {
                        withCredentials: true,
                        timeout: 10000,
                        ...(originalRequest.sessionMutationContext ? { signal: getSessionMutationAbortSignal() } : {}),
                        headers: {
                            [CSRF_HEADER_NAME]: csrf,
                            [AUTH_DEVICE_HEADER]: getAuthDeviceId(),
                        },
                    }
                );
                const accessToken = refreshResponse.data.access_token;
                // A rotated access token is valid for this retry only if it still
                // belongs to the original session, including same-Account re-login.
                ensureMutationContext(originalRequest, accessToken || null);
                setAccessToken(accessToken);
                if (refreshResponse.data.access_restriction) {
                    store.commit('setAccessRestriction', refreshResponse.data.access_restriction);
                    window.dispatchEvent(new CustomEvent('pubchat:account-access-restricted'));
                }
                originalRequest.headers = originalRequest.headers || {};
                originalRequest.headers.Authorization = `Bearer ${accessToken}`;
                processQueue(null, accessToken);
                return $api(originalRequest);
            } catch (refreshError) {
                try { ensureMutationContext(originalRequest); }
                catch (staleError) {
                    processQueue(staleError);
                    return Promise.reject(staleError);
                }
                processQueue(refreshError);
                // A transport failure or server outage does not revoke a session.
                if (refreshError.response?.status === 401) expireSession();
                return Promise.reject(refreshError);
            } finally {
                isRefreshing = false;
            }
        }

        return Promise.reject(error);
    }
);

export default $api;
