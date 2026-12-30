import { readDraftGeneration } from './conversationDrafts.js';

// The composer and an optimistic bubble can request the same operation.
// Register synchronously before dispatch; every caller shares one outcome
// until canonical ACK, explicit failure, or a declared uncertain timeout.
const attemptsByStore = new WeakMap();
export function runMessageAttempt(store, scope, frontId, operation) {
  const key = JSON.stringify([readDraftGeneration(), scope.surface, scope.target, scope.senderUid, frontId]);
  let attempts = attemptsByStore.get(store);
  if (!attempts) { attempts = new Map(); attemptsByStore.set(store, attempts); }
  if (attempts.has(key)) return attempts.get(key);
  const attempt = Promise.resolve().then(operation);
  attempts.set(key, attempt);
  const release = () => { if (attempts.get(key) === attempt) attempts.delete(key); };
  attempt.then(release, release);
  return attempt;
}

// A sent socket frame is not delivery. Only a canonical server row belonging
// to the submitted conversation/author confirms the client identity.
const sameScope = (row, scope, frontId) => {
  if (!row || row.frontId !== frontId) return false;
  const sender = row.sender_uid || row.sender?.uid || row.author_uid;
  const target = scope.surface === 'dm' ? row.receiver_uid : row.room_uid;
  return String(sender) === String(scope.senderUid) && String(target) === String(scope.target);
};
export const isCanonicalDelivery = (row, scope, frontId) => Boolean(
  row?.uid && !String(row.uid).startsWith('local:') && sameScope(row, scope, frontId),
);

export function waitForMessageConfirmation(store, readRows, scope, frontId, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let timer;
    let unsubscribe = () => {};
    const finish = (error) => {
      unsubscribe();
      clearTimeout(timer);
      if (error) reject(error); else resolve({ confirmed: true });
    };
    const inspect = () => {
      const rows = readRows() || [];
      if (rows.some(row => isCanonicalDelivery(row, scope, frontId))) {
        finish();
        return true;
      }
      const submitted = rows.find(row => !row.uid && sameScope(row, scope, frontId));
      if (submitted?.status === 'error' || submitted?.status === 'uncertain') {
        finish(Object.assign(new Error('Подтверждение не получено. Можно повторить отправку.'), {
          uncertain: submitted.status === 'uncertain',
        }));
        return true;
      }
      return false;
    };
    unsubscribe = store.subscribe(inspect);
    timer = setTimeout(() => finish(Object.assign(
      new Error('Не получено подтверждение. Можно повторить отправку.'),
      { uncertain: true, timedOut: true },
    )), timeoutMs);
    inspect();
  });
}
