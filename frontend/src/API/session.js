let accessToken = null;
let sessionGeneration = 0;
let sessionAbort = new AbortController();

// The claims are used only to compare an already-authorized browser session,
// never to grant access. The backend still validates every signed token.
const sessionIdentity = (token) => {
    try {
        const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        return payload.type === 'access' && typeof payload.sub === 'string' && payload.sub
            && typeof payload.sid === 'string' && payload.sid
            ? JSON.stringify([payload.sub, payload.sid]) : null;
    } catch { return null; }
};

export const invalidateSessionMutationContext = () => {
    sessionGeneration += 1;
    sessionAbort.abort();
};

export const captureSessionMutationContext = () => ({
    generation: sessionGeneration,
    identity: sessionIdentity(accessToken),
});

export const isSessionMutationContextCurrent = (context, token = accessToken) => Boolean(
    context?.identity && context.generation === sessionGeneration && !sessionAbort.signal.aborted
    && sessionIdentity(accessToken) === context.identity && sessionIdentity(token) === context.identity
);

export const getSessionMutationAbortSignal = () => sessionAbort.signal;

export const getAccessToken = () => accessToken;

export const setAccessToken = (token) => {
    accessToken = token || null;
    if (accessToken && sessionAbort.signal.aborted) sessionAbort = new AbortController();
};

export const clearAccessToken = () => {
    invalidateSessionMutationContext();
    accessToken = null;
};

export const hasSessionHint = () => localStorage.getItem('auth') === 'true';
