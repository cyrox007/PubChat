import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { boundedHeif, prepareChatImage, rasterMatches, MAX_CHAT_FILE_BYTES } from '../src/utils/chatAttachmentImages.js';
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
const sandbox={navigator:{platform:'test'},WebSocket:{OPEN:1},mediaTypes:new Set(['image']),hasPeerCryptoDevices:async()=>{if(failCheck)throw Error('private data');return peerCrypto;},sendEncryptedAttachment:async()=>{if(failUpload)throw Error('private data');return {encrypted:true,response:{message:{uid:'canonical'}}};},isCanonicalDelivery:row=>row?.uid==='canonical',mediaKindForFile:()=> 'image',crypto:globalThis.crypto};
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
const refs={props:{isDisabled:false,senderUid:'owner'},sending:{value:false},filesPreparing:{value:0},messageInput:{value:'text fixture'},selectedFiles:{value:[]},recordedMedia:{value:null},replyTo:{value:null},sendError:{value:''}};
const composerContext={...refs,key:JSON.stringify(['account','persona','dm','peer']),replyVersion:0,mounted:true,generation:0,readPendingSend:()=>null,readDraftRevision:()=>0,readDraftGeneration:()=>0,determineContentType:({files})=>files.length?'image':'text',fileAsDataUrl:async()=> 'data:image/png;base64,fixture',uuidv4:()=>crypto.randomUUID(),startPendingSend:()=>true,submitPending:async entry=>sent.push(entry)};
vm.createContext(composerContext);vm.runInContext(prepareSource+'\nthis.prepareMessage=prepareMessage;',composerContext);
await composerContext.prepareMessage();assert.equal(sent[0].payload.content,'text fixture');assert.equal(sent[0].payload.content_type,'text');
refs.selectedFiles.value=[{type:'image/png',size:9}];await composerContext.prepareMessage();assert.equal(sent[1].payload.content_type,'image');assert.equal(sent[1].payload.media_metadata.files[0].type,'image/png');
refs.messageInput.value='blocked';for(const blocked of [refs.sending,refs.filesPreparing]){blocked.value=true;await composerContext.prepareMessage();assert.equal(sent.length,2);blocked.value=false;}
refs.props.isDisabled=true;await composerContext.prepareMessage();assert.equal(sent.length,2);
console.log('Actual composer guards and text/photo pending submit: PASS');
