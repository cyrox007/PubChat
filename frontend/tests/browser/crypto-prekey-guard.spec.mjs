import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

const moduleSource = await readFile(new URL('../../src/crypto/deviceIdentity.js', import.meta.url));

test('device keys are not advertised after partial or unreadable local CryptoKey persistence', async ({page}) => {
  const server=createServer((req,res)=>{
    if(req.url==='/deviceIdentity.js'){res.setHeader('content-type','text/javascript');res.end(moduleSource);}
    else {res.setHeader('content-type','text/html');res.end('<!doctype html><title>Synthetic fixture</title>');}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const result=await page.evaluate(async()=>{
      const identity=await import('/deviceIdentity.js');
      const request=r=>new Promise((res,rej)=>{r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});
      const done=tx=>new Promise((res,rej)=>{tx.oncomplete=res;tx.onerror=tx.onabort=()=>rej(tx.error);});
      const inspect=async()=>{
        const db=await request(indexedDB.open('pubchat-device-crypto-v1',1));
        try{const t=db.transaction(['meta','keys','prekeys'],'readonly');
          return await Promise.all(['meta','keys','prekeys'].map(n=>request(t.objectStore(n).count())));
        }finally{db.close();}
      };
      // Observe only actual native X25519 generation errors. WebKit 26.0
      // occasionally throws OperationError here before any storage writes;
      // errors from signing, import, persistence or later assertions remain fatal.
      const generate=SubtleCrypto.prototype.generateKey;
      const nativeGenerationErrors=new WeakSet();
      SubtleCrypto.prototype.generateKey=async function(algorithm,...args){
        try{return await generate.call(this,algorithm,...args);}
        catch(error){
          if(algorithm?.name==='X25519'&&error.name==='OperationError')nativeGenerationErrors.add(error);
          throw error;
        }
      };
      const ensure=async()=>{
        for(let attempt=0;;attempt++){
          try{return await identity.ensureDeviceIdentity({oneTimePrekeyCount:1});}
          catch(error){
            if(!nativeGenerationErrors.has(error))throw error;
            if(!(await inspect()).every(n=>n===0))throw Error('native key generation failure left partial identity');
            if(attempt===1)throw error;
          }
        }
      };
      // Reproduce a native generation failure deterministically as well: no
      // identity or key may be published after this security-critical error.
      const nativeWrapper=SubtleCrypto.prototype.generateKey;
      const synthetic=new DOMException('synthetic generation failure','OperationError');
      SubtleCrypto.prototype.generateKey=function(){return Promise.reject(synthetic);};
      let generationRejected=false;
      try{await identity.ensureDeviceIdentity({oneTimePrekeyCount:1});}
      catch(error){generationRejected=error===synthetic;}
      finally{SubtleCrypto.prototype.generateKey=nativeWrapper;}
      const generationAtomic=generationRejected&&(await inspect()).every(n=>n===0);

      // A synchronous error after queuing identity data must abort all writes.
      const native=IDBObjectStore.prototype.put;
      let injected=false;
      IDBObjectStore.prototype.put=function(value,...args){
        if(this.name==='prekeys'){injected=true;throw new DOMException('synthetic failure','DataError');}
        return native.call(this,value,...args);
      };
      let rejected=false;
      let atomicError;
      try{await ensure();}catch(error){rejected=true;atomicError=error;}
      finally{IDBObjectStore.prototype.put=native;}
      const unavailable=error=>nativeGenerationErrors.has(error)
        || ['DataError','NotSupportedError'].includes(error?.name)
        || ['crypto_storage_unavailable','crypto_unsupported'].includes(error?.message);
      if(!injected&&!unavailable(atomicError))throw Error('prekey write failure was not exercised');
      const atomic=rejected&&(await inspect()).every(n=>n===0);

      // Some engines (WebKit 26.0 Linux) cannot store X25519 inline or
      // roundtrip the private key at all. No such engine may advertise keys.
      let capability;
      let payload;
      try{payload=await ensure();}
      catch(error){
        if(!unavailable(error))throw error;
        // Retry through the same gate. A transient native generation error
        // may recover; in that case verify the valid identity normally.
        try{payload=await ensure();}
        catch(retryError){
          if(!unavailable(retryError))throw retryError;
          capability='unsupported-fail-closed';
        }
        // A storage failure remains fail-closed; only the separately observed
        // transient native generation error may recover into a valid identity.
        if(payload&&!nativeGenerationErrors.has(error))throw Error('advertised-unreadable');
      }
      if(payload){
        if(payload.one_time_prekeys.length!==1)throw Error('missing prekey');
        const db=await request(indexedDB.open('pubchat-device-crypto-v1',1));
        try {
          const t=db.transaction('keys','readwrite');const complete=done(t);
          t.objectStore('keys').delete('identity-dh-private');await complete;
        }finally{db.close();}
        let rejectedCorrupt=false;
        try{await identity.ensureDeviceIdentity();}catch{rejectedCorrupt=true;}
        const stillRevocable=Boolean((await identity.getDeviceRegistrationPayload()).device_uid);
        capability=rejectedCorrupt&&stillRevocable?'valid-then-rejected-corrupt':'advertised-corrupt';
      }
      SubtleCrypto.prototype.generateKey=generate;
      await identity.clearLocalDeviceIdentity();
      return {atomic,generationAtomic,capability,cleared:(await inspect()).every(n=>n===0)};
    });
    expect(result).toMatchObject({atomic:true,generationAtomic:true,cleared:true});
    expect(['valid-then-rejected-corrupt','unsupported-fail-closed']).toContain(result.capability);
  } finally {await new Promise(res=>server.close(res));}
});
