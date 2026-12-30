import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Exercise the real service-worker handlers with controlled browser client
// boundaries. This is a deterministic contract test, not physical OS delivery.
const origin = 'https://pubchat.example';
const room = '11111111-1111-4111-8111-111111111111';
const notification = '22222222-2222-4222-8222-222222222222';
const exact = `/spaces/${room}?reply=${notification}`;
const handlers = {};
let windows = [], displayed = [], opened = [], forwarded = [], navigated = [], focused = 0, closed = 0;
const self = {
    location:{origin}, addEventListener:(name, fn) => handlers[name]=fn,
    clients:{matchAll:async()=>windows,openWindow:async url => {opened.push(url);return {};} },
    registration:{showNotification:async (title,options) => displayed.push({title,options})},
};
vm.runInNewContext(readFileSync(new URL('../public/service-worker.js',import.meta.url),'utf8'),{self,URL});
const fire = async (type,event) => {
    let promise;
    handlers[type]({...event,waitUntil:value=>promise=value});
    await promise;
};
const push = url => fire('push',{data:{json:()=>({type:'space_reply',title:'Reply',body:'Generic',tag:'generic',room_uid:room,url})}});
const click = url => fire('notificationclick',{notification:{data:{url},close:()=>closed++}});
const reset = () => {windows=[];displayed=[];opened=[];forwarded=[];navigated=[];focused=closed=0;};
await push(exact);
assert.equal(displayed.length,1);
assert.deepEqual(JSON.parse(JSON.stringify(displayed[0].options.data)),{url:exact});
await click(displayed[0].options.data.url);
assert.deepEqual(opened,[origin+exact]);
assert.equal(closed,1);
reset();
windows=[{url:origin+'/',focused:false,visibilityState:'hidden',focus:async()=>{focused++;},navigate:async url=>{navigated.push(url);return {};}}];
await push(exact);
await click(displayed[0].options.data.url);
assert.equal(focused,1);
assert.deepEqual(navigated,[origin+exact]);
assert.deepEqual(opened,[]);
reset();
windows=[{url:origin+'/',focused:true,visibilityState:'visible',postMessage: value=>forwarded.push(value)}];
await push(exact);
assert.equal(displayed.length,0);
assert.deepEqual(JSON.parse(JSON.stringify(forwarded)),[{type:'pubchat:push-received',eventType:'space_reply',roomUid:room}]);
reset();
windows=[{url:origin+'/',focus:async()=>{throw Error('closed')},navigate:async()=>{throw Error('closed')}}];
await click(exact);
assert.deepEqual(opened,[origin+exact]);
reset();
const cases = [
    ['/messenger','/messenger'], ['/notifications','/notifications'],
    [`/spaces/${room}`,'/notifications'],
    [`/spaces/${room}?reply=not-a-uuid`,'/notifications'],
    [exact+'&room=other','/notifications'], [exact+'#anchor','/notifications'],
    ['https://evil.example/','/messenger'], ['//evil.example/','/messenger'],
    ['/\\evil.example/','/messenger'], ['/\t/evil.example/','/messenger'], ['/admin','/messenger'],
    [null,'/messenger'],
];
for(const [input, expected] of cases){
    reset();
    await push(input);
    assert.equal(displayed[0].options.data.url,expected);
    // Old notifications are independently validated at click time.
    await click(input);
    assert.deepEqual(opened,[origin+expected]);
}
console.log('WEB_PUSH_EXACT_LINK_HANDLER_PASS');
