// One dialog is the authoritative list+badge projection. Realtime updates
// it immediately, including a peer not known to the initial HTTP snapshot.
const count = value => Math.max(0, Number(value) || 0);
export const dialogMessageTime = value => {
  if (!value) return null;
  // Server timestamps are UTC; historic API strings omit the UTC suffix.
  const source = String(value);
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(source) ? source + 'Z' : source;
  const parsed = Date.parse(utc);
  return Number.isFinite(parsed) ? parsed : null;
};
const newer = (first, second) => {
  const a = dialogMessageTime(first);
  const b = dialogMessageTime(second);
  return a !== null && (b === null || a > b);
};
const preview = message => message.encrypted || message.content_type === 'e2ee'
  ? 'Защищённое сообщение'
  : String(message.content || '') || (message.content_type === 'text' ? '' : 'Вложение');

export function liveDialog(previous, peer, message, increment) {
  const old = previous || { partner_id:peer, partner:{}, unread_count:0 };
  const time = message.created_at || (Number.isFinite(message.timestamp?.getTime?.()) ? message.timestamp.toISOString() : null);
  const sender = message.sender || {};
  const partner = message.isCurrentUser ? old.partner : {
    ...old.partner,
    ...Object.fromEntries(['username','display_name','avatar'].filter(field => sender[field] !== undefined).map(field => [field,sender[field]])),
  };
  const updateLatest = !old.last_message_time || newer(time, old.last_message_time)
    || dialogMessageTime(time) === dialogMessageTime(old.last_message_time);
  return {
    ...old,
    partner_id:peer,
    partner,
    unread_count: count(old.unread_count) + (increment ? 1 : 0),
    ...(updateLatest ? { last_message:preview(message), last_message_time:time, last_message_uid:message.uid } : {}),
  };
}

// A strictly newer committed message cannot be in an atomic snapshot
// whose latest row is older. Matching latest UID proves inclusion. For a
// tied/older unknown row (or a server without the additive UID marker),
// preserve the best known count and request a bounded post-event refresh.
export function mergeDialogSnapshot(index, rows, refresh, activeDialog) {
  const result = {};
  const grouped = new Map();
  for (const event of refresh.events) {
    if (!grouped.has(event.peer)) grouped.set(event.peer, []);
    grouped.get(event.peer).push(event);
  }
  let reconcile = Boolean(refresh.overflow);
  for (const row of rows) {
    const peer = row.partner_id;
    if (!peer) continue;
    const existing = index[peer];
    const events = grouped.get(peer) || [];
    const definitelyLater = event => Boolean(row.last_message_uid) && event.uid !== row.last_message_uid && newer(event.time, row.last_message_time);
    const later = events.filter(event => event.increment && definitelyLater(event));
    const ambiguous = events.some(event => event.increment && !definitelyLater(event) && event.uid !== row.last_message_uid);
    const locallyRead = Boolean(refresh.readPeers[peer]);
    // Read selection wins over a delayed HTTP count; increments after
    // closing this dialog are already represented in the live projection.
    let unread = activeDialog === peer ? 0 : locallyRead
      ? count(existing?.unread_count)
      : count(row.unread_count) + later.length;
    if (ambiguous && activeDialog !== peer && !locallyRead) {
      unread = Math.max(unread, count(existing?.unread_count));
      reconcile = true;
    }
    const keepLiveLatest = existing && events.length && (
      newer(existing.last_message_time, row.last_message_time) ||
      (dialogMessageTime(existing.last_message_time) === dialogMessageTime(row.last_message_time)
       && existing.last_message_uid !== row.last_message_uid)
    );
    result[peer] = {
      ...row,
      partner: { ...existing?.partner, ...row.partner },
      unread_count: unread,
      ...(keepLiveLatest ? {
        last_message:existing.last_message,
        last_message_time:existing.last_message_time,
        last_message_uid:existing.last_message_uid,
      } : {}),
    };
    grouped.delete(peer);
  }
  // A peer absent from the snapshot but received during that request
  // cannot be dropped; preserve the provisional row and its unread count.
  for (const peer of grouped.keys()) {
    if (index[peer]) result[peer] = index[peer];
  }
  if (refresh.overflow) {
    for (const [peer, row] of Object.entries(index)) {
      if (!result[peer]) result[peer] = row;
      else result[peer].unread_count = Math.max(result[peer].unread_count, count(row.unread_count));
    }
  }
  return { index: result, reconcile };
}
export const sortedDialogs = index => Object.values(index).sort((a,b) =>
  (dialogMessageTime(b.last_message_time) || 0) - (dialogMessageTime(a.last_message_time) || 0));
