// Private drafts and unconfirmed submissions live only in the authenticated tab.
const drafts = new Map();
const pending = new Map();
const subscribers = new Map();
const MAX_DRAFTS = 100;
const MAX_PENDING = 20;
let revision = 0;
let generation = 0;
export const readDraftGeneration = () => generation;
export const conversationDraftKey = (account, persona, surface, target) =>
  account && persona && ['dm', 'space'].includes(surface) && target ? JSON.stringify([account, persona, surface, target]) : '';
export const readConversationDraft = key => key ? drafts.get(key)?.text || '' : '';
export const readDraftRevision = key => drafts.get(key)?.revision || 0;
export const writeConversationDraft = (key, value) => {
  if (!key || readConversationDraft(key) === value) return;
  drafts.delete(key);
  // Keep the revision even when cleared, so an older in-flight ACK cannot
  // erase text that was edited and then returned to the original value.
  drafts.set(key, { text: value, revision: ++revision });
  while (drafts.size > MAX_DRAFTS) {
    const candidate = [...drafts.keys()].find(k => !pending.has(k));
    if (!candidate) break;
    drafts.delete(candidate);
  }
};
const notify = (key, completed = null) => {
  for (const listener of subscribers.get(key) || []) listener(pending.get(key) || null, completed);
};
export const readPendingSend = key => pending.get(key) || null;
export const subscribePendingSend = (key, listener) => {
  if (!subscribers.has(key)) subscribers.set(key, new Set());
  subscribers.get(key).add(listener);
  return () => {
    subscribers.get(key)?.delete(listener);
    if (!subscribers.get(key)?.size) subscribers.delete(key);
  };
};
export const startPendingSend = (key, entry, originalGeneration = generation) => {
  if (!key || originalGeneration !== generation || pending.has(key) || pending.size >= MAX_PENDING) return false;
  pending.set(key, entry);
  notify(key);
  return true;
};
export const updatePendingSend = (key, entry, changes) => {
  if (pending.get(key) !== entry) return false;
  Object.assign(entry, changes);
  notify(key);
  return true;
};
export const completePendingSend = (key, entry) => {
  if (pending.get(key) !== entry) return false;
  const clearText = readDraftRevision(key) === entry.revision;
  if (clearText) writeConversationDraft(key, '');
  pending.delete(key);
  notify(key, { entry, clearText });
  return true;
};
export const deferPendingSend = (key, entry) => {
  if (pending.get(key) !== entry || entry.status === 'sending') return false;
  pending.delete(key);
  notify(key);
  return true;
};
export const clearConversationDrafts = () => {
  generation++;
  drafts.clear();
  const keys = [...pending.keys()];
  pending.clear();
  keys.forEach(key => notify(key));
};
