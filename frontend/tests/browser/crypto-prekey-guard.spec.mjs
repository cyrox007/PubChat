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
      // A synchronous error after queuing identity data must abort all writes.
      const native=IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put=function(value,...args){
        if(this.name==='prekeys')throw new DOMException('synthetic failure','DataError');
        return native.call(this,value,...args);
      };
      let rejected=false;
      try{await identity.ensureDeviceIdentity({oneTimePrekeyCount:1});}catch{rejected=true;}
      finally{IDBObjectStore.prototype.put=native;}
      const atomic=rejected&&(await inspect()).every(n=>n===0);
      // Some engines (WebKit 26.0 Linux) cannot store X25519 inline or
      // roundtrip the private key at all. No such engine may advertise keys.
      let capability;
      try {
        const payload=await identity.ensureDeviceIdentity({oneTimePrekeyCount:1});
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
      } catch(error) {
        if(!['DataError','NotSupportedError'].includes(error.name)&&!['crypto_storage_unavailable','crypto_unsupported'].includes(error.message))throw error;
        let advertised=false;
        try{await identity.ensureDeviceIdentity();advertised=true;}catch{}
        capability=advertised?'advertised-unreadable':'unsupported-fail-closed';
      }
      await identity.clearLocalDeviceIdentity();
      return {atomic,capability,cleared:(await inspect()).every(n=>n===0)};
    });
    expect(result).toMatchObject({atomic:true,cleared:true});
    expect(['valid-then-rejected-corrupt','unsupported-fail-closed']).toContain(result.capability);
  } finally {await new Promise(res=>server.close(res));}
});
