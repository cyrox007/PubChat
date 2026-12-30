import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { boundedHeif, prepareChatImage, rasterMatches, MAX_CHAT_FILE_BYTES } from '../src/utils/chatAttachmentImages.js';
import { checkedChatJson, dmWireMessage, assertPlaintextTextLength, assertEncryptedPayload, checkEncryptedRequest, attachmentSelectionError, MAX_CHAT_WIRE_BYTES } from '../src/utils/chatMessageBudget.js';
import { uploadErrorNotice } from '../src/utils/uploadErrorNotice.js';
const png = Uint8Array.from([137,80,78,71,13,10,26,10,1]);
const jpg = Uint8Array.from([255,216,255,1]);
const original = new File([jpg], 'photo.jpeg', {type:'image/jpeg'});
const fallback = new Blob([png], {type:'image/png'});
const converted = await prepareChatImage(original, async () => fallback);
assert.equal(converted.type,'image/png');
assert.equal(converted.name,'photo.png');
assert(await rasterMatches(converted));
assert.equal((await prepareChatImage(original, async () => new Blob([png],{type:'image/webp'}))).type,'image/jpeg');
assert.equal((await prepareChatImage(original, async () => {throw Error('decode');})).type,'image/jpeg');
await assert.rejects(prepareChatImage(new File([png],'bad.jpg',{type:'image/jpeg'}),async x=>x));
await assert.rejects(prepareChatImage(new File([new Uint8Array(MAX_CHAT_FILE_BYTES+1)],'large.jpg',{type:'image/jpeg'}),async x=>x));
const box=(type,...items)=>{const body=Buffer.concat(items);const h=Buffer.alloc(8);h.writeUInt32BE(body.length+8);h.write(type,4);return Buffer.concat([h,body]);};
const ext=(w,h)=>{const data=Buffer.alloc(12);data.writeUInt32BE(w,4);data.writeUInt32BE(h,8);return box('ispe',data);};
const heif=(w,h)=> new File([box('ftyp',Buffer.from('heic\0\0\0\0mif1')),box('meta',Buffer.alloc(4),box('iprp',box('ipco',ext(w,h))))],'photo.heic',{type:'image/heic'});
const accepted=heif(8000,6000);
assert.equal(await boundedHeif(accepted),true);
assert.equal(await boundedHeif(heif(10000,10000)),false);
assert.equal(await boundedHeif(new File([jpg],'x.heic',{type:'image/heic'})),false);
const normalized=await prepareChatImage(accepted,async()=>{throw Error('HEIF must not use normal compressor');},async f=>{assert(await boundedHeif(f));return fallback;});
assert.equal(normalized.type,'image/png');
await assert.rejects(prepareChatImage(accepted,async x=>x,async()=>{throw Error('unsupported native decoder');}),/HEIC\/HEIF/);
await assert.rejects(prepareChatImage(accepted,async x=>x,async()=>new Blob([jpg],{type:'image/heic'})),/HEIC\/HEIF/);
assert.match(uploadErrorNotice('upload_content_mismatch'),/формату/);
assert.equal(uploadErrorNotice('__proto__'),null);
assert.equal(uploadErrorNotice('arbitrary-server-detail'),null);
// Execute the exact store actions with a synthetic transport. A failed E2EE
// upload must not produce an ordinary WS message, including device-check failure.
const source = readFileSync(new URL('../src/stores/messenger.js',import.meta.url),'utf8');
const method = source.slice(source.indexOf('async sendPrivateMessage('),source.indexOf('\n        retryPrivateMessage('));
const notices=[]; const frames=[]; let peerCrypto=true, failCheck=false, failUpload=true;
const sandbox={checkedChatJson,dmWireMessage,assertPlaintextTextLength,assertEncryptedAttachmentFits:(file,kind,caption)=>assertEncryptedPayload({file,kind,caption}),navigator:{platform:'test'},WebSocket:{OPEN:1},mediaTypes:new Set(['image']),hasPeerCryptoDevices:async()=>{if(failCheck)throw Error('private data');return peerCrypto;},sendEncryptedAttachment:async()=>{if(failUpload)throw Error('private data');return {encrypted:true,response:{message:{uid:'canonical'}}};},isCanonicalDelivery:row=>row?.uid==='canonical',mediaKindForFile:()=> 'image',crypto:globalThis.crypto};
vm.createContext(sandbox); vm.runInContext(`this.action = ({${method}}).sendPrivateMessage`,sandbox);
const state={socket:{readyState:1,send:x=>frames.push(x)},connectionState:'connected'};
const commit=(name,value)=>notices.push({name,value});
const msg={content_type:'image',media_metadata:{files:[{type:normalized.type,url:'data:image/png;base64,fixture'}]},receiver_uid:'fixture',frontId:'fixture'};
await assert.rejects(sandbox.action({state,commit},msg),error=>error.retryUnsafe===true);
assert.equal(frames.length,0); assert.match(notices.at(-1).value.message,/В открытом виде/);
failCheck=true; await assert.rejects(sandbox.action({state,commit},msg),/e2ee_attachment_check_failed/); assert.equal(frames.length,0);
failCheck=false; failUpload=false;
assert.equal((await sandbox.action({state,commit},msg)).encrypted,true); assert.equal(frames.length,0);
peerCrypto=false; assert.equal((await sandbox.action({state,commit},msg)).encrypted,false);assert.equal(frames.length,1);
assert.equal(JSON.parse(frames[0]).media_metadata.files[0].type,'image/png');
console.log('Attachment preparation, HEIF bounds, actual MIME/signatures, error mapping and DM fail-closed dispatch: PASS');

// Exercise actual composer guard with Vue-like refs (truthiness of the ref
// object is not the boolean value). Both text and media must reach the pending submit owner.
const composerSource=readFileSync(new URL('../src/components/MessageComposer/index.vue',import.meta.url),'utf8');
const prepareSource=composerSource.slice(composerSource.indexOf('const prepareMessage = async'),composerSource.indexOf('\nonUnmounted('));
const sent=[];
const refs={props:{isDisabled:false,senderUid:'owner',validateMessage:checkedChatJson},sending:{value:false},filesPreparing:{value:0},messageInput:{value:'text fixture'},selectedFiles:{value:[]},recordedMedia:{value:null},replyTo:{value:null},sendError:{value:''}};
const composerContext={...refs,key:JSON.stringify(['account','persona','dm','peer']),replyVersion:0,attachmentErrorVersion:0,MAX_CHAT_FILE_BYTES,mounted:true,generation:0,readPendingSend:()=>null,readDraftRevision:()=>0,readDraftGeneration:()=>0,determineContentType:({files})=>files.length?'image':'text',fileAsDataUrl:async()=> 'data:image/png;base64,fixture',uuidv4:()=>crypto.randomUUID(),startPendingSend:()=>true,submitPending:async entry=>sent.push(entry)};
vm.createContext(composerContext);vm.runInContext(prepareSource+'\nthis.prepareMessage=prepareMessage;',composerContext);
await composerContext.prepareMessage();assert.equal(sent[0].payload.content,'text fixture');assert.equal(sent[0].payload.content_type,'text');
refs.selectedFiles.value=[{type:'image/png',size:9}];await composerContext.prepareMessage();assert.equal(sent[1].payload.content_type,'image');assert.equal(sent[1].payload.media_metadata.files[0].type,'image/png');
refs.messageInput.value='blocked';for(const blocked of [refs.sending,refs.filesPreparing]){blocked.value=true;await composerContext.prepareMessage();assert.equal(sent.length,2);blocked.value=false;}
refs.props.isDisabled=true;await composerContext.prepareMessage();assert.equal(sent.length,2);
console.log('Actual composer guards and text/photo pending submit: PASS');

// Exact serialized byte bounds, including non-ASCII and escaped metadata.
const payloadAt = n => ({message:'x'.repeat(n-14)});
assert.equal(Buffer.byteLength(checkedChatJson(payloadAt(14_984_480))),14_984_480);
assert.equal(Buffer.byteLength(checkedChatJson(payloadAt(MAX_CHAT_WIRE_BYTES))),MAX_CHAT_WIRE_BYTES);
assert.throws(()=>checkedChatJson(payloadAt(16_804_102)),error=>error.localRejected===true);
assert.throws(()=>checkedChatJson({content:'Ж'.repeat(MAX_CHAT_WIRE_BYTES/2)}),error=>error.localRejected===true);
assert.throws(()=>checkedChatJson({media_metadata:{files:[],voice:'a'.repeat(MAX_CHAT_WIRE_BYTES),waveform:[1]}}),error=>error.localRejected===true);
assert.throws(()=>checkEncryptedRequest({envelopes:[{ciphertext:'a'.repeat(MAX_CHAT_WIRE_BYTES)}]}),error=>error.localRejected===true);
assert.doesNotThrow(()=>assertEncryptedPayload({x:'a'.repeat(16_384-16-8)}));
assert.throws(()=>assertEncryptedPayload({x:'a'.repeat(16_384-16-7)}),error=>error.localRejected===true);
assert.equal(attachmentSelectionError([{type:'image/png'}],{type:'image/heif'},'dm'),'');
assert.match(attachmentSelectionError([{type:'image/png'}],{type:'application/pdf'},'space'),/отдельными сообщениями/);
assert.match(attachmentSelectionError([{type:'image/png'}],{type:'video/mp4'},'dm'),/отдельными сообщениями/);
assert.match(attachmentSelectionError([{type:'audio/ogg'}],{type:'audio/mpeg'},'space'),/одному аудиофайлу/);
// Both ordinary transports refuse the exact full serialized frame before
// an optimistic row or write. No fallback to plaintext for E2EE rejection.
const roomSource=readFileSync(new URL('../src/stores/chat.js',import.meta.url),'utf8');
const roomMethod=roomSource.slice(roomSource.indexOf('sendMessage({ state, commit }'),roomSource.indexOf('\n        retryMessage('));
const roomSandbox={checkedChatJson,assertPlaintextTextLength,WebSocket:{OPEN:1}};
vm.createContext(roomSandbox);vm.runInContext(`this.action = ({${roomMethod}}).sendMessage`,roomSandbox);
const huge={...msg,content:'Ж'.repeat(MAX_CHAT_WIRE_BYTES/2)};
const beforeFrames=frames.length, beforeNotices=notices.length;
assert.throws(()=>roomSandbox.action({state,commit},huge),error=>error.localRejected===true);
await assert.rejects(sandbox.action({state,commit},huge),error=>error.localRejected===true);
assert.equal(frames.length,beforeFrames);assert.equal(notices.length,beforeNotices);
const roomRetry=roomSource.slice(roomSource.indexOf('retryMessage({ state, commit }'),roomSource.indexOf('clearNotifications({ commit }'));
vm.runInContext(`this.retry=({${roomRetry}}).retryMessage`,roomSandbox);
const dmRetry=source.slice(source.indexOf('retryPrivateMessage({ state, commit }'),source.indexOf('requestConversation({ state }'));
vm.runInContext(`this.retry=({${dmRetry}}).retryPrivateMessage`,sandbox);
const pending={frontId:'oversize',status:'error',outgoing:huge};
assert.throws(()=>roomSandbox.retry({state:{...state,messages:[pending]},commit},'oversize'),error=>error.localRejected===true);
assert.throws(()=>sandbox.retry({state:{...state,conversations:{fixture:[pending]}},commit},{peerUid:'fixture',frontId:'oversize'}),error=>error.localRejected===true);
assert.equal(frames.length,beforeFrames);assert.equal(notices.length,beforeNotices);
peerCrypto=true;
await assert.rejects(sandbox.action({state,commit},{...msg,content:'Ж'.repeat(9_000)}),error=>error.localRejected===true);
assert.equal(frames.length,beforeFrames);assert.equal(notices.length,beforeNotices);
refs.props.isDisabled=false;refs.messageInput.value='Ж'.repeat(MAX_CHAT_WIRE_BYTES/2);
await composerContext.prepareMessage();assert.equal(sent.length,2);assert.match(refs.sendError.value,/16 МБ/);assert.equal(refs.messageInput.value.length,MAX_CHAT_WIRE_BYTES/2);assert.equal(refs.selectedFiles.value.length,1);
console.log('Wire and encrypted envelope budget, mixed family, exact store guards, local draft preservation: PASS');

// Exercise the actual pending completion subscriber against selection revisions.
const subscriptionSource=composerSource.slice(composerSource.indexOf('const unsubscribePending = subscribePendingSend'),composerSource.indexOf('// A delayed echo'));
let ack;
const selection={value:'новая ошибка'},selected={value:[]};
const ackSandbox={key:'fixture',subscribePendingSend:(key,fn)=>{ack=fn;return ()=>{};},pendingState:{value:null},attachmentErrorVersion:2,attachmentError:selection,messageInput:{value:''},selectedFiles:selected,recordedMedia:{value:null},replyTo:{value:null},replyVersion:0};
vm.createContext(ackSandbox);vm.runInContext(subscriptionSource,ackSandbox);
ack(null,{entry:{snapshot:{attachmentErrorVersion:1,files:[]}},clearText:false});assert.equal(selection.value,'новая ошибка');
ack(null,{entry:{snapshot:{attachmentErrorVersion:2,files:[]}},clearText:false});assert.equal(selection.value,'');
console.log('Attachment error cleared only by matching ACK revision: PASS');

// Run the actual encrypted-send entry point, not an alternative algorithm.
// Oversized plaintext must not claim targets, advance any ratchet or send.
const e2eeSource=readFileSync(new URL('../src/crypto/messengerE2EE.js',import.meta.url),'utf8');
const e2eeEntry=e2eeSource.slice(e2eeSource.indexOf('export const sendEncryptedPayload ='),e2eeSource.indexOf('export const sendEncryptedText =')).replace('export const','const');
let e2eeEffects=0;
const e2eeContext={assertEncryptedPayload,ensureRegisteredDevice:async()=>{},getDeviceRegistrationPayload:async()=>({}),peerDirectory:async()=>[{}],assertPeerDirectoryAcknowledged:async()=>{},buildTargets:async()=>{e2eeEffects++;throw Error('must not claim');},encryptForSession:async()=>{e2eeEffects++;},CryptoService:{sendEncryptedMessage:async()=>{e2eeEffects++;}}};
vm.createContext(e2eeContext);vm.runInContext(e2eeEntry+'this.sendEncryptedPayload=sendEncryptedPayload;',e2eeContext);
await assert.rejects(e2eeContext.sendEncryptedPayload({receiverUid:'fixture',payload:{type:'text',text:'Ж'.repeat(10_000)},frontId:'fixture'}),error=>error.localRejected===true);
assert.equal(e2eeEffects,0);
console.log('Protected envelope overflow rejected before target claim and ratchet: PASS');

assert.doesNotThrow(()=>assertPlaintextTextLength('😀'.repeat(1000)));
assert.throws(()=>assertPlaintextTextLength('😀'.repeat(1001)),error=>error.localRejected===true && /1000/.test(error.message));
peerCrypto=false;
assert.throws(()=>roomSandbox.action({state,commit},{...msg,content:'Ж'.repeat(1001)}),error=>error.localRejected===true && /1000/.test(error.message));
await assert.rejects(sandbox.action({state,commit},{...msg,content:'Ж'.repeat(1001)}),error=>error.localRejected===true && /1000/.test(error.message));
assert.equal(frames.length,beforeFrames);assert.equal(notices.length,beforeNotices);
// An E2EE attachment caption is not subject to the plaintext DB column length.
peerCrypto=true;assert.equal((await sandbox.action({state,commit},{...msg,content:'Ж'.repeat(1001)})).encrypted,true);
console.log('Plaintext 1000 Unicode character schema boundary without E2EE restriction: PASS');
