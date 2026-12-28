import assert from 'node:assert/strict';
import { conversationDraftKey as key, readConversationDraft as read, writeConversationDraft as write, clearConversationDrafts as clear } from '../src/utils/conversationDrafts.js';
const a=key('account','persona-a','dm','peer-a'), b=key('account','persona-a','dm','peer-b'), c=key('account','persona-b','dm','peer-a'), d=key('account','persona-a','space','peer-a');
assert.equal(new Set([a,b,c,d]).size,4);write(a,'A');write(b,'B');write(c,'C');write(d,'D');assert.equal(read(a),'A');assert.equal(read(b),'B');assert.equal(read(c),'C');assert.equal(read(d),'D');write(a,'');assert.equal(read(a),'');clear();assert.equal(read(b),'');assert.equal(read(c),'');assert.equal(key(null,'persona','dm','peer'),'');write('','private');assert.equal(read(''),'');
console.log('UX01_DRAFT_ISOLATION_PASS');
