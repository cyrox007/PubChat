import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const handlers = {};
const origin = 'https://example.test';
const map = new Map();
const keyOf = key => typeof key === 'string' ? key : key.url;
let online = true, response = new Response('online', {headers:{'content-type':'text/html'}});
const offlineHtml = readFileSync(new URL('../public/offline.html',import.meta.url),'utf8');
let validOffline = false;
let failOpen = null, failMatch = false, failPut = false, failKeys = false;
let fetchCount = 0, skipCount = 0, claimCount = 0;
const cache = name => {
  if (!map.has(name)) map.set(name,new Map());
  const rows=map.get(name);
  return {
    addAll: async keys => keys.forEach(key => rows.set(key,new Response('neutral offline'))),
    match: async key => { if (failMatch) throw Error('cache read failure'); return rows.get(keyOf(key))?.clone(); },
    put: async (key,value) => { if (failPut) throw Error('cache write failure'); rows.set(keyOf(key),value.clone()); },
    keys: async () => [...rows.keys()],
    delete: async key => rows.delete(keyOf(key)),
  };
};
map.set('pubchat-shell-v1',new Map([['/index.html',new Response('old private HTML')]]));
const caches = {
  open: async name=>{ if (failOpen === name) throw Error('cache open failure'); return cache(name); },
  keys:async()=>{ if (failKeys) throw Error('cache enumeration failure'); return [...map.keys()]; }, delete:async name=>map.delete(name),
  match:async (key,options)=>cache(options.cacheName).match(key),
};
vm.runInNewContext(readFileSync(new URL('../public/service-worker.js',import.meta.url),'utf8'),{
  self:{location:{origin},addEventListener:(name,fn)=>handlers[name]=fn,skipWaiting:async()=>{skipCount++;},clients:{claim:async()=>{claimCount++;}}},
  URL, Response, caches, fetch: async(input, options)=>{
    fetchCount++;
    if (input?.mode === 'navigate') assert.equal(options.cache,'no-store');
    if(!online) throw Error('offline');
    if (input instanceof URL && input.pathname === '/offline.html') {
      assert.deepEqual(options.credentials,'omit');
      return new Response(validOffline ? offlineHtml : '<html>wrong SPA document</html>',{headers:{'content-type':'text/html'}});
    }
    return response.clone();
  },
});
let denied; handlers.install({waitUntil:value=>denied=value});
await assert.rejects(denied,/Public offline document is unavailable/);
assert(!map.has('pubchat-shell-v3'));
validOffline = true;
for (const name of ['install','activate']) {
  let promise; handlers[name]({waitUntil:value=>promise=value}); await promise;
}
assert(!map.has('pubchat-shell-v1'));
function request(path, mode='navigate', destination='', method='GET', headers={}) {
  let promise;
  handlers.fetch({request:{url:origin+path,mode,destination,method,headers:new Headers(headers)},respondWith:value=>promise=value});
  return promise;
}
assert.equal(await (await request('/messenger')).text(),'online');
assert(![...map.values()].some(rows=>rows.has('/index.html')));
assert.equal(request('/api/identity/v2/refresh'),undefined);
assert.equal(request('/admin'),undefined);
assert.equal(request('/api/messages','cors','image'),undefined);
assert.equal(request('/assets/app-abc12345.js','cors','script','POST'),undefined);
assert.equal(request('/assets/app-abc12345.js','cors','script','GET',{authorization:'test'}),undefined);
online=false;
const offline = await request('/spaces/test');
assert.equal(offline.status,503);
assert.equal(await offline.text(),offlineHtml);
online=true;
response=new Response('private marker',{headers:{'cache-control':'private','content-type':'application/javascript'}});
assert.equal(await (await request('/assets/app-abc12345.js','cors','script')).text(),'private marker');
assert.equal(map.get('pubchat-runtime-v3').size,0);
response=new Response('immutable',{headers:{'cache-control':'public,max-age=3600','content-type':'application/javascript'}});
assert.equal(await (await request('/assets/app-abc12345.js','cors','script')).text(),'immutable');
assert.equal(map.get('pubchat-runtime-v3').size,1);
// A valid cached public asset still serves without a network request.
let beforeFetch=fetchCount;
assert.equal(await (await request('/assets/app-abc12345.js','cors','script')).text(),'immutable');
assert.equal(fetchCount,beforeFetch);
// Broken runtime storage must never suppress a healthy network response.
for (const fault of ['open','match','put']) {
  failOpen = fault==='open' ? 'pubchat-runtime-v3' : null;
  failMatch = fault==='match';
  failPut = fault==='put';
  const key='/assets/app-'+fault+'abc12345.js';
  response=new Response('network-'+fault,{headers:{'cache-control':'public,max-age=3600','content-type':'application/javascript'}});
  beforeFetch=fetchCount;
  assert.equal(await (await request(key,'cors','script')).text(),'network-'+fault);
  assert.equal(fetchCount,beforeFetch+1);
}
failOpen=null;failMatch=false;failPut=false;
// Storage failure is not a reason to block a recovery worker being installed
// or claiming a tab. An invalid offline document still fails closed above.
map.set('other-app-cache',new Map([['/private-marker',new Response('untouched')]]));
failOpen='pubchat-shell-v3';
let beforeSkip=skipCount, beforeClaim=claimCount;
let install; handlers.install({waitUntil:value=>install=value}); await install;
assert.equal(skipCount,beforeSkip+1);
failOpen=null; failKeys=true;
let activate; handlers.activate({waitUntil:value=>activate=value}); await activate;
assert.equal(claimCount,beforeClaim+1);
failKeys=false;
assert.equal(await map.get('other-app-cache').get('/private-marker').text(),'untouched');
assert(![...map.values()].some(rows=>rows.has('/index.html')));
console.log('PWA_CACHE_FAILURE_NETWORK_RECOVERY_PASS');
console.log('PWA_OFFLINE_PRIVACY_PASS');
