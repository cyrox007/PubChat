import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.location = { origin: 'https://pubchat.ru' };

const { avatarFallbackDataUrl, publicAssetUrl } = await import('../src/utils/publicAssetUrl.js');

assert.equal(publicAssetUrl('/uploads/images/avatar.webp'), '/api/uploads/images/avatar.webp');
assert.equal(publicAssetUrl('uploads/images/avatar.webp'), '/api/uploads/images/avatar.webp');
assert.equal(publicAssetUrl('/static/default_male.webp'), '/api/static/default_male.webp');
assert.equal(publicAssetUrl('/api/uploads/images/avatar.webp'), '/api/uploads/images/avatar.webp');
assert.equal(
	publicAssetUrl('https://pubchat.ru/uploads/images/avatar.webp'),
	'/api/uploads/images/avatar.webp',
);
assert.equal(
	publicAssetUrl('https://pubchat.ru/static/default_male.webp?v=1#avatar'),
	'/api/static/default_male.webp?v=1#avatar',
);
assert.equal(
	publicAssetUrl('https://cdn.example.com/uploads/images/avatar.webp'),
	'https://cdn.example.com/uploads/images/avatar.webp',
);
assert.equal(publicAssetUrl('/images/frontend-logo.svg'), '/images/frontend-logo.svg');
assert.match(avatarFallbackDataUrl('A'), /^data:image\/svg\+xml/);

console.log('Public asset URL regression guard passed');

// Actual API response normalizer preserves binary ciphertext, not just URL
// helper outputs. Ordinary JSON avatar rewriting must still work.
const apiSource=readFileSync(new URL('../src/API/index.js',import.meta.url),'utf8');
const normalizeSource=apiSource.slice(apiSource.indexOf('const normalizeAvatarUrl'),apiSource.indexOf('export const clearCsrfToken'));
const normalize=Function('window',normalizeSource+'\nreturn normalizePublicAssetFields;')({location:globalThis.location});
const ciphertext=Uint8Array.from([0,255,128,1]).buffer;
assert.equal(normalize(ciphertext),ciphertext);
assert.deepEqual([...new Uint8Array(normalize(ciphertext))],[0,255,128,1]);
const blob=new Blob([ciphertext]);assert.equal(normalize(blob),blob);
assert.deepEqual(normalize({data:[{avatar:'/uploads/images/avatar.webp'}]}),{data:[{avatar:'https://pubchat.ru/uploads/images/avatar.webp'}]});
console.log('API JSON avatar normalization preserves actual ArrayBuffer and Blob response: PASS');
