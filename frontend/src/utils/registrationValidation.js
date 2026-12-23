/**
 * Browser-safe validation shared by the registration form and CI regression tests.
 * This is only a format/preflight check; Identity v2 remains authoritative.
 */
export const isValidRegistrationHandle = (value) =>
    typeof value === 'string' && /^[A-Za-z0-9_.]{3,32}$/.test(value.trim());

export const isValidOptionalRegistrationEmail = (value) => {
    if (typeof value !== 'string') return false;
    const email = value.trim();
    if (email === '') return true;
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
    const [local, domain] = email.split('@');
    // Catch common malformed domains and local parts before the backend's EmailStr check.
    return !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') &&
        !domain.startsWith('.') && !domain.endsWith('.') && !domain.includes('..');
};

/** Identity v2 responds with { available: boolean }. Unknown shapes fail closed. */
export const parseHandleAvailability = (data) => {
    if (data?.available === true) return 'available';
    if (data?.available === false) return 'taken';
    return 'unverified';
};


export const parseRegistrationPolicy = (data) => {
    const policy = data?.registration_policy;
    if (policy?.max_characters !== 128) return null;
    if (policy.max_utf8_bytes !== 72 && policy.max_utf8_bytes !== null) return null;
    return { maxBytes: policy.max_utf8_bytes };
};
export const registrationPasswordLength = value => Array.from(value).length;
export const registrationPasswordBytes = value => new TextEncoder().encode(value).length;
export const violatesRegistrationPolicy = (value, policy) => policy?.maxBytes === 72 &&
    (registrationPasswordBytes(value) > 72 || value.includes('\x00'));


const MAX_RETRY_MILLIS = 2_147_483_647;
const IMF_FIXDATE = /^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/;
export const retryAfterMilliseconds = (header, now = Date.now()) => {
    const raw = typeof header === 'string' || typeof header === 'number' ? String(header).trim() : '';
    if (/^[0-9]+$/.test(raw)) {
        const seconds = Number(raw);
        return Number.isSafeInteger(seconds) && seconds <= Math.floor(MAX_RETRY_MILLIS / 1000)
            ? seconds * 1000 : 2000;
    }
    if (!IMF_FIXDATE.test(raw)) return 2000;
    const until = Date.parse(raw);
    // Round-trip rejects rollover dates, incorrect weekday and trailing garbage.
    if (!Number.isFinite(until) || new Date(until).toUTCString() !== raw) return 2000;
    const remaining = Math.max(0, until - now);
    return Number.isFinite(remaining) && remaining <= MAX_RETRY_MILLIS ? remaining : 2000;
};
