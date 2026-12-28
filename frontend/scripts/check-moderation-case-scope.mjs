import assert from 'node:assert/strict';
import { createModerationCaseScope } from '../src/utils/moderationCaseScope.js';

const scope = createModerationCaseScope();
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
let data = null;
const load = async (result) => {
  const token = scope.capture();
  if (!token) return;
  const value = await result;
  if (scope.accepts(token)) data = value;
};
scope.select('case-A:claim-A', true);
const old = deferred();
const pending = load(old.promise);
scope.select('case-B:claim-B', true);
await load(Promise.resolve('B'));
old.resolve('A');
await pending;
assert.equal(data, 'B');

const beforeReentry = scope.capture();
scope.select('case-A:claim-A', true);
scope.select('case-B:claim-B', true);
assert.equal(scope.accepts(beforeReentry), false);

const beforeLoss = scope.capture();
scope.select('case-B:claim-B', false);
assert.equal(scope.accepts(beforeLoss), false);
assert.equal(scope.capture(), null);
const claim = scope.capture(false);
assert.equal(scope.accepts(claim), true);
scope.select('case-B:new-claim', true);
assert.equal(scope.accepts(claim), false);
const beforeInvalidation = scope.capture();
scope.invalidate();
assert.equal(scope.accepts(beforeInvalidation), false);
const beforeUnmount = scope.capture();
scope.select(null, false);
assert.equal(scope.accepts(beforeUnmount), false);
assert.equal(scope.capture(false), null);
console.log('MODERATION_CASE_SCOPE_PASS');
