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
const cache = name => {
  if (!map.has(name)) map.set(name,new Map());
  const rows=map.get(name);
  return {
    addAll: async keys => keys.forEach(key => rows.set(key,new Response('neutral offline'))),
    match: async key => rows.get(keyOf(key))?.clone(),
    put: async (key,value) => rows.set(keyOf(key),value.clone()),
    keys: async () => [...rows.keys()],
    delete: async key => rows.delete(keyOf(key)),
  };
};
map.set('pubchat-shell-v1',new Map([['/index.html',new Response('old private HTML')]]));
const caches = {
  open: async name=>cache(name), keys:async()=>[...map.keys()], delete:async name=>map.delete(name),
  match:async (key,options)=>cache(options.cacheName).match(key),
};
vm.runInNewContext(readFileSync(new URL('../public/service-worker.js',import.meta.url),'utf8'),{
  self:{location:{origin},addEventListener:(name,fn)=>handlers[name]=fn,skipWaiting:async()=>{},clients:{claim:async()=>{}}},
  URL, Response, caches, fetch: async(input, options)=>{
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
console.log('PWA_OFFLINE_PRIVACY_PASS');
