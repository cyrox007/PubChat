// Private text-only drafts live in the current authenticated tab, never on disk.
const drafts = new Map();
const MAX_DRAFTS = 100;
export const conversationDraftKey = (account, persona, surface, target) =>
  account && persona && ['dm', 'space'].includes(surface) && target ? JSON.stringify([account, persona, surface, target]) : '';
export const readConversationDraft = key => key ? drafts.get(key) || '' : '';
export const writeConversationDraft = (key, value) => {
  if (!key) return;
  drafts.delete(key);
  if (value) drafts.set(key, value);
  while (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value);
};
export const clearConversationDrafts = () => drafts.clear();
