import { test, expect } from '@playwright/test';

// Drive real composer controls with synthetic capture, not a fabricated WS
// frame. A 7 MiB voice recording is within the raw 10 MiB limit, but the
// existing protocol carries the data URL in both `files[0].url` and `voice`.
async function rejectOversizedRecording(page,composer,frames,socketState) {
  await page.evaluate(()=>{
    const raw=new Uint8Array(7*1024*1024), view=new DataView(raw.buffer);
    const put=(offset,text)=>raw.set([...text].map(c=>c.charCodeAt(0)),offset);
    put(0,'RIFF');view.setUint32(4,raw.length-8,true);put(8,'WAVE');put(12,'fmt ');view.setUint32(16,16,true);
    view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,8000,true);view.setUint32(28,8000,true);
    view.setUint16(32,1,true);view.setUint16(34,8,true);put(36,'data');view.setUint32(40,raw.length-44,true);
    raw.fill(128,44);
    const fixture=new Blob([raw],{type:'audio/wav'});
    const stream={getTracks:()=>[{stop(){}}]};
    window.__photoCaptureCalls=0;
    const getUserMedia=async()=>{window.__photoCaptureCalls++;return stream;};
    // Safari may return a fresh MediaDevices wrapper; shadow the getter and
    // its prototype instead of modifying only one ephemeral wrapper.
    Object.defineProperty(Object.getPrototypeOf(navigator.mediaDevices),'getUserMedia',{configurable:true,value:getUserMedia});
    Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia}});
    Object.defineProperty(window,'MediaRecorder',{configurable:true,value:class {
      static isTypeSupported(){return true;}
      mimeType='audio/wav';state='inactive';
      start(){this.state='recording';}
      stop(){this.state='inactive';queueMicrotask(()=>{this.ondataavailable?.({data:fixture});this.onstop?.();});}
    }});
    Object.defineProperty(window,'AudioContext',{configurable:true,value:class {
      createAnalyser(){return {frequencyBinCount:8,getByteFrequencyData(data){data.fill(0);}};}
      createMediaStreamSource(){return {connect(){}};}
      close(){return Promise.resolve();}
    }});
  });
  const onConsole=async msg=>{if(msg.text().includes('Media recording permission failed')){const error=await msg.args()[1]?.evaluate(e=>({name:e.name,message:e.message}));console.log('CAPTURE_FIXTURE_ERROR',JSON.stringify(error));}};
  page.on('console',onConsole);
  const record=composer.getByRole('button',{name:'Записать голосовое',exact:true});
  await expect(record).toBeEnabled();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await record.click();
  const stop=composer.getByRole('button',{name:'Остановить запись',exact:true});
  await expect(stop).toBeVisible();
  expect(await page.evaluate(()=>window.__photoCaptureCalls)).toBe(1);
  await stop.click();page.off('console',onConsole);
  const preview=composer.locator('.recorded-preview');await expect(preview).toBeVisible();
  const sizes=await preview.locator('audio').evaluate(async audio=>{
    const blob=await (await fetch(audio.src)).blob();
    const url=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(blob);});
    const json=JSON.stringify({media_metadata:{files:[{url}],voice:url}});
    return {raw:blob.size,wireLowerBound:new TextEncoder().encode(json).byteLength};
  });
  console.log('VOICE_WIRE_FIXTURE',JSON.stringify(sizes));
  expect(sizes.raw).toBe(7*1024*1024);expect(sizes.wireLowerBound).toBeGreaterThan(16*1024*1024);
  const before=frames();
  await composer.getByRole('button',{name:'Отправить запись',exact:true}).click();
  await expect(composer.locator('.composer__error')).toContainText('16 МБ');
  await expect(preview).toBeVisible(); // The original recording wasn't lost.
  await expect(composer.locator('.composer__delivery')).toHaveCount(0);
  expect(frames()).toBe(before);expect(await socketState()).toBe(1);
  await composer.getByRole('button',{name:'Удалить запись',exact:true}).click();
  await expect(preview).toHaveCount(0);
}
async function registerFixture(page,handle,name) {
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill(name);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  return page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getUser.uid);
}

// Real built Vue composer, same-origin local PostgreSQL/WS stack. Never send
// files to production. Linux WebKit is Safari-like, not native iOS Photos.
test('photo composer rejects unsupported inputs, sends PNG and shows precise WS upload error', async ({page}, testInfo) => {
  test.setTimeout(120000);
  const base = new URL(process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173');
  expect(['127.0.0.1','localhost']).toContain(base.hostname);
  let frontId;
  let roomFrames=0;
  const trace = { outgoing: null, response: null, socketClosed: false, pageErrors: 0 };
  page.on('pageerror', () => trace.pageErrors++);
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/v2/rooms/')) return;
    socket.on('close', () => trace.socketClosed = true);
    socket.on('framesent', ({payload}) => {
      try {
        const frame = JSON.parse(payload);
        if (frame.frontId && frame.content_type) roomFrames++;
        if (frame.content !== 'photo fixture') return;
        frontId = frame.frontId;
        const f = frame.media_metadata?.files?.[0];
        trace.outgoing = { contentType: frame.content_type, mime: f?.type, dataUrlType: f?.url?.match(/^data:([^;,]+)/)?.[1], byteCount: f?.size };
      } catch { /* ignore non-JSON test transport */ }
    });
    socket.on('framereceived', ({payload}) => {
      try {
        const frame = JSON.parse(payload);
        if (!frontId || frame.frontId !== frontId) return;
        trace.response = { type: frame.type, errorType: frame.error_type, committed: Boolean(frame.uid) };
      } catch { /* ignore non-JSON test transport */ }
    });
  });
  const handle = 'pwph'+Date.now().toString(36)+Math.random().toString(36).slice(2,7);
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('Photo fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('button',{name:'Создать пространство'}).first().click();
  await page.getByLabel('Название').fill('Photo fixture '+handle);
  await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
  await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
  await expect(page.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
  const composer = page.locator('.composer');
  await rejectOversizedRecording(page,composer,()=>roomFrames,()=>page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.chat.socket.readyState));
  expect(trace.socketClosed).toBe(false);
  const picker = composer.locator('input[type="file"]');
  await picker.setInputFiles({name:'invalid.heic',mimeType:'image/heic',buffer:Buffer.from('not HEIF')});
  await expect(composer.getByRole('alert')).toContainText('HEIC/HEIF');
  await expect(composer.locator('.composer-file')).toHaveCount(0);
  await picker.setInputFiles({name:'unknown.txt',mimeType:'text/plain',buffer:Buffer.from('fixture')});
  await expect(composer.getByRole('alert')).toContainText('тип файла не поддерживается');
  await picker.setInputFiles({name:'large.jpg',mimeType:'image/jpeg',buffer:Buffer.alloc(10*1024*1024+1)});
  await expect(composer.getByRole('alert')).toContainText('10 МБ');
  const png = Buffer.from(await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=32;canvas.height=32;
    const c=canvas.getContext('2d');c.fillStyle='#fe8a10';c.fillRect(0,0,32,32);
    return canvas.toDataURL('image/png').split(',')[1];
  }),'base64');
  await picker.setInputFiles({name:'fixture.png',mimeType:'image/png',buffer:png});
  await expect(composer.getByText('Подготовка файлов…',{exact:true})).toHaveCount(0,{timeout:30000});
  await expect(composer.locator('.composer-file img')).toBeVisible();
  await expect(composer.getByRole('alert')).toHaveCount(0);
  // Valid image stays selected when later document/video conflicts. No server
  // reject or loss of the valid image; warning belongs to this selection.
  for (const [name,mimeType] of [['fixture.pdf','application/pdf'],['fixture.mp4','video/mp4']]) {
    await picker.setInputFiles({name,mimeType,buffer:Buffer.from('synthetic')});
    await expect(composer.getByRole('alert')).toContainText('отдельными сообщениями');
    await expect(composer.locator('.composer-file')).toHaveCount(1);
  }
  // The DB text column is varchar(1000); this bounded input survives WebKit
  // without its 524288-character clamp. Actual photo and text must remain.
  const input=composer.getByPlaceholder('Сообщение',{exact:true}),before=roomFrames;
  await input.fill('Ж'.repeat(1001));
  await composer.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect(composer.locator('.composer__error')).toContainText('1000 символов');
  expect(await input.evaluate(el=>el.value.length)).toBe(1001);
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.locator('.composer__delivery')).toHaveCount(0);
  expect(roomFrames).toBe(before);expect(trace.socketClosed).toBe(false);
  await composer.getByPlaceholder('Сообщение',{exact:true}).fill('photo fixture');
  await composer.getByRole('button',{name:'Отправить',exact:true}).click();
  // ACK and persisted real synthetic attachment, not merely optimistic row.
  // The trace prints only synthetic MIME/type/status and never base64, IDs,
  // tokens, file names, raw error detail or user messages.
  try {
    await expect.poll(() => trace.outgoing).not.toBeNull();
    await expect.poll(() => trace.response).not.toBeNull();
    expect(trace.response).toMatchObject({type:'message', committed:true});
    await expect(page.locator('.message').filter({hasText:'photo fixture'}).locator('[aria-label="Сохранено на сервере"]')).toBeVisible();
  } catch (error) {
    const state = await page.evaluate(() => {
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      const msg=store.state.chat.messages.find(item=>item.content==='photo fixture');
      return { status:msg?.status, committed:Boolean(msg?.uid), noticeType:store.state.chat.realtimeNotice?.type, connection:store.state.chat.connectionState };
    });
    console.log('PHOTO_FIXTURE_DIAGNOSTIC',JSON.stringify({trace,state}));
    await page.screenshot({path:testInfo.outputPath('space-photo-failed.png')});
    throw error;
  }
  await expect(composer.getByRole('alert')).toHaveCount(0); // ACK clears only matching selection warning.
  const file = await page.evaluate(()=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const m=store.state.chat.messages.find(item=>item.content==='photo fixture'&&item.uid);
    return m?.media_metadata?.files?.[0];
  });
  expect(['image/webp','image/png','image/jpeg']).toContain(file.type);
  expect(file.size).toBeGreaterThan(0);
  await page.screenshot({path:testInfo.outputPath('space-photo.png')});
  // The actual server signature validator must reject intentionally mislabeled
  // synthetic fixture bytes, and exact error_type must reach the visible UI.
  await page.evaluate(()=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const user=store.getters.getUser;
    return store.dispatch('chat/sendMessage',{frontId:crypto.randomUUID(),content:'wrong format fixture',content_type:'image',media_metadata:{files:[{url:'data:image/webp;base64,iVBORw0KGgo=',name:'wrong.webp',type:'image/webp',size:8}]},sender:{uid:user.uid,name:user.display_name||user.username},status:'sending'});
  });
  await expect(page.getByText('Содержимое файла не соответствует его формату. Выберите другой файл.',{exact:true})).toBeVisible();
  await expect(page.locator('.message').filter({hasText:'wrong format fixture'}).locator('[aria-label="Сервер отклонил отправку"]')).toBeVisible();
});

// Two distinct synthetic accounts, real privacy consent, real persisted dialog
// and real WebSockets. No intercepted dialog-list or encryption responses.
test('DM oversized complete wire never dispatches; valid photo ACK clears matching warning', async ({page,browser})=>{
  test.setTimeout(120000);
  const base=new URL(process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173');
  expect(['127.0.0.1','localhost']).toContain(base.hostname);
  let frames=0, closed=false, committed=false, frontId;
  page.on('websocket',socket=>{
    if(!socket.url().includes('/ws/v2/messenger'))return;
    socket.on('close',()=>closed=true);
    socket.on('framesent',({payload})=>{try{const m=JSON.parse(payload);if(m.action==='send_message'){frames++;if(m.content==='dm photo fixture')frontId=m.frontId;}}catch{}});
    socket.on('framereceived',({payload})=>{try{const m=JSON.parse(payload);if(frontId&&m.frontId===frontId&&m.uid)committed=true;}catch{}});
  });
  const handle='pwpdb'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  const recipientContext=await browser.newContext({baseURL:base.href});
  try {
  const recipientPage=await recipientContext.newPage();
  const peer=await registerFixture(recipientPage,handle+'r','DM recipient fixture');
  await recipientPage.goto('/profile');
  await recipientPage.getByRole('button',{name:'Настроить образ'}).click();
  await recipientPage.getByLabel('Кто может начинать личный диалог').selectOption('everyone');
  const saved=recipientPage.waitForResponse(r=>r.url().endsWith('/identity/v2/privacy')&&r.request().method()==='PATCH');
  await recipientPage.getByRole('button',{name:'Сохранить изменения'}).click();
  expect((await saved).ok()).toBe(true);
  const me=await registerFixture(page,handle,'DM photo fixture');
  await expect.poll(()=>page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.messenger.connectionState)).toBe('connected');
  // Seed a real conversation through the same send action and actual server
  // ACL, then open the persisted peer from the production dialog listing.
  const seedId=await page.evaluate(async peer=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const me=store.getters.getUser.uid,id=crypto.randomUUID();
    const canvas=document.createElement('canvas');canvas.width=canvas.height=8;canvas.getContext('2d').fillRect(0,0,8,8);
    const url=canvas.toDataURL('image/png');
    await store.dispatch('messenger/sendPrivateMessage',{frontId:id,receiver_uid:peer,sender:{uid:me},content:'seed dialog fixture',content_type:'image',media_metadata:{files:[{url,name:'seed.png',type:'image/png',size:atob(url.split(',')[1]).length}]}});
    return id;
  },peer);
  await expect.poll(()=>page.evaluate(({peer,id})=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters['messenger/getConversation'](peer).some(row=>row.frontId===id&&row.uid),{peer,id:seedId})).toBe(true);
  const messengerLink=page.locator('a[href="/messenger"]:visible').first();
  await expect(messengerLink).toBeVisible();await messengerLink.click();
  await expect(page).toHaveURL(/\/messenger$/);
  await expect(page.locator(`[data-peer="${peer}"]`)).toBeVisible();
  await page.locator(`[data-peer="${peer}"]`).click();
  const composer=page.locator('.composer'),input=composer.getByPlaceholder('Сообщение',{exact:true});
  await expect(input).toBeEnabled();
  await rejectOversizedRecording(page,composer,()=>frames,()=>page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.messenger.socket.readyState));
  expect(closed).toBe(false);
  const picker=composer.locator('input[type="file"]');
  const pdf=Buffer.alloc(6*1024*1024);pdf.write('%PDF-1.7');
  await picker.setInputFiles([{name:'first.pdf',mimeType:'application/pdf',buffer:pdf},{name:'second.pdf',mimeType:'application/pdf',buffer:pdf}]);
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.getByRole('alert')).toContainText('11 МБ');
  await composer.getByRole('button',{name:'Удалить файл'}).click();
  const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=8;c.getContext('2d').fillRect(0,0,8,8);return c.toDataURL('image/png').split(',')[1];}),'base64');
  await picker.setInputFiles([{name:'fixture.png',mimeType:'image/png',buffer:png},{name:'fixture.pdf',mimeType:'application/pdf',buffer:Buffer.from('fixture')}]);
  await expect(composer.getByText('Подготовка файлов…',{exact:true})).toHaveCount(0,{timeout:30000});
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.getByRole('alert')).toContainText('отдельными сообщениями');
  const before=frames;
  await input.fill('Ж'.repeat(1001));
  await composer.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect(composer.locator('.composer__error')).toContainText('1000 символов');
  expect(await input.evaluate(el=>el.value.length)).toBe(1001);
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.locator('.composer__delivery')).toHaveCount(0);
  expect(frames).toBe(before);expect(closed).toBe(false);
  const direct=await page.evaluate(async peer=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const me=store.getters.getUser.uid;
    try {await store.dispatch('messenger/sendPrivateMessage',{frontId:crypto.randomUUID(),receiver_uid:peer,sender:{uid:me},content:'fixture',content_type:'image',media_metadata:{files:[{type:'image/png',url:'data:image/png;base64,'+'a'.repeat(16*1024*1024)}]}});return false;}
    catch(error){return error.localRejected===true && store.state.messenger.socket.readyState===1;}
  },peer);
  expect(direct).toBe(true);expect(frames).toBe(before);expect(closed).toBe(false);
  await input.fill('dm photo fixture');
  await composer.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect.poll(()=>committed).toBe(true);
  await expect(composer.locator('.composer__delivery')).toHaveCount(0);
  await expect(composer.locator('.composer-file')).toHaveCount(0);
  await expect(composer.getByRole('alert')).toHaveCount(0);
  expect(frames).toBe(before+1);expect(closed).toBe(false);
  await expect.poll(()=>recipientPage.evaluate(me=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters['messenger/getConversation'](me).some(row=>row.content==='dm photo fixture'&&row.uid),me)).toBe(true);
  } finally {await recipientContext.close();}
});
