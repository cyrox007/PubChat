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
