import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';

// Drive real composer controls with synthetic capture, not a fabricated WS
// frame. A 7 MiB voice recording is within the raw 10 MiB limit, but the
// existing protocol carries the data URL in both `files[0].url` and `voice`.
async function prepareOversizedRecording(page,composer) {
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
  return preview;
}
async function rejectOversizedRecording(page,composer,frames,socketState) {
  const preview=await prepareOversizedRecording(page,composer);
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
  // Deterministic UI event from the existing PWA registration lifecycle.
  // This is a layout/interaction regression, not a simulated worker update.
  await input.fill('draft while updating');
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('pubchat:app-update-ready')));
  const updateNotice=page.locator('.update-notice');
  await expect(updateNotice).toBeVisible();
  await expect(updateNotice.getByRole('button',{name:'Обновить',exact:true})).toBeVisible();
  await expect(updateNotice.getByRole('button',{name:'Скрыть уведомление об обновлении'})).toBeVisible();
  await expect(input).toHaveValue('draft while updating');
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  const updateLayout=await page.evaluate(()=>({
    noticeBottom:document.querySelector('.update-notice').getBoundingClientRect().bottom,
    composerTop:document.querySelector('.composer').getBoundingClientRect().top,
    composerBottom:document.querySelector('.composer').getBoundingClientRect().bottom,
    viewportHeight:innerHeight,
  }));
  expect(updateLayout.noticeBottom).toBeLessThanOrEqual(updateLayout.composerTop+1);
  expect(updateLayout.composerBottom).toBeLessThanOrEqual(updateLayout.viewportHeight+2);
  await composer.getByRole('button',{name:'Удалить файл'}).click();
  await expect(composer.locator('.composer-file')).toHaveCount(0);
  await expect(input).toHaveValue('draft while updating');
  await expect(updateNotice).toBeVisible();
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
  await expect(updateNotice).toBeVisible();
  await input.fill('draft after sending');
  await updateNotice.getByRole('button',{name:'Скрыть уведомление об обновлении'}).click();
  await expect(updateNotice).toHaveCount(0);
  await expect(input).toHaveValue('draft after sending');
  } finally {await recipientContext.close();}
});

// This fixture changes only the conversation preference of two accounts just
// registered by the test; no privileged app endpoint, policy mocking or real user.
function setProtectedFixturePair(me,peer,handle) {
  execFileSync(process.env.PUBCHAT_TEST_PYTHON || 'python',['-c',`
import os, sys, uuid, psycopg2
assert os.environ.get('DB_HOST') == '127.0.0.1'
assert os.environ.get('DB_NAME') in ('chat_browser_ci','pubchat_193')
me, peer = [uuid.UUID(x) for x in sys.argv[1:3]]
handle = sys.argv[3]
assert handle.startswith('pweev') and me != peer
with psycopg2.connect(host=os.environ['DB_HOST'],port=os.environ['DB_PORT'],dbname=os.environ['DB_NAME'],user=os.environ['DB_USER'],password=os.environ['DB_PASSWORD']) as conn:
    with conn.cursor() as cur:
        cur.execute('SELECT handle FROM personas WHERE account_uid IN (%s,%s)', (str(me),str(peer)))
        assert sorted(row[0] for row in cur.fetchall()) == sorted([handle,handle+'r'])
        low, high = sorted([me,peer])
        cur.execute("INSERT INTO private_conversation_encryption (account_low_uid,account_high_uid,mode,set_by_account_uid,created_at,updated_at) VALUES (%s,%s,'e2ee',%s,now(),now())",(str(low),str(high),str(me)))
`,me,peer,handle],{stdio:'pipe'});
}

test('protected DM voice uses actual encrypted binary HTTP instead of oversized ordinary WS',async({page,browser,browserName})=>{
  // WebKit's independent CryptoKey/IndexedDB prekey registration defect is
  // tracked separately; this actual crypto regression uses Chromium, while
  // ordinary transport cases above run on every engine.
  test.skip(browserName!=='chromium','Actual protected transport requires working IndexedDB CryptoKey registration');
  test.setTimeout(180000);
  const base=new URL(process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173');
  expect(['127.0.0.1','localhost']).toContain(base.hostname);
  const handle='pweev'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  const recipientContext=await browser.newContext({baseURL:base.href});
  try {
    const recipientPage=await recipientContext.newPage();
    const peer=await registerFixture(recipientPage,handle+'r','Protected voice receiver');
    await recipientPage.goto('/profile');
    await recipientPage.getByRole('button',{name:'Настроить образ'}).click();
    await recipientPage.getByLabel('Кто может начинать личный диалог').selectOption('everyone');
    const saved=recipientPage.waitForResponse(r=>r.url().endsWith('/identity/v2/privacy')&&r.request().method()==='PATCH');
    await recipientPage.getByRole('button',{name:'Сохранить изменения'}).click();
    expect((await saved).ok()).toBe(true);
    const me=await registerFixture(page,handle,'Protected voice sender');
    await page.goto('/profile');
    await page.getByRole('button',{name:'Настроить образ'}).click();
    await page.getByLabel('Кто может начинать личный диалог').selectOption('everyone');
    const senderSaved=page.waitForResponse(r=>r.url().endsWith('/identity/v2/privacy')&&r.request().method()==='PATCH');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    expect((await senderSaved).ok()).toBe(true);
    // Ordinary seeds create the real dialog without registering crypto. The
    // protected enrollment below exercises the actual UI, never a fake device.
    async function seed(sender,receiver) {
      await expect.poll(()=>sender.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.messenger.connectionState)).toBe('connected');
      const id=await sender.evaluate(async receiver=>{
        const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store,id=crypto.randomUUID();
        const result=await store.dispatch('messenger/sendPrivateMessage',{frontId:id,receiver_uid:receiver,sender:{uid:store.getters.getUser.uid},content:'protected transport seed',content_type:'text'});
        if(result.encrypted!==false)throw new Error('Seed must be ordinary');return id;
      },receiver);
      await expect.poll(()=>sender.evaluate(({receiver,id})=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters['messenger/getConversation'](receiver).some(row=>row.frontId===id&&row.uid),{receiver,id})).toBe(true);
    }
    await seed(page,peer);await seed(recipientPage,me);
    setProtectedFixturePair(me,peer,handle);
    async function openConversation(browserPage,partner) {
      await browserPage.locator('a[href="/messenger"]:visible').first().click();
      await expect(browserPage).toHaveURL(/\/messenger$/);
      await browserPage.locator(`[data-peer="${partner}"]`).click();
      await expect(browserPage.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
    }
    await openConversation(recipientPage,me);
    await openConversation(page,peer);
    const recipientInput=recipientPage.getByPlaceholder('Сообщение',{exact:true});
    const composer=page.locator('.composer');
    await expect(recipientPage.locator('.conversation-encryption__copy strong')).toHaveText('E2EE не готово');
    // First fresh E2EE-only account can explicitly attempt a protected text.
    // Its device is registered while delivery safely fails with no peer key.
    const recipientRegistration=recipientPage.waitForResponse(r=>r.url().endsWith('/crypto/v1/devices')&&r.request().method()==='POST');
    await recipientInput.fill('Protected enrollment draft');
    await recipientPage.getByRole('button',{name:'Отправить',exact:true}).click();
    expect((await recipientRegistration).status()).toBe(201);
    await expect(recipientPage.locator('.composer [role=alert]')).toBeVisible();
    await expect(recipientInput).toHaveValue('Protected enrollment draft');
    // The second fresh device registers on its protected text attempt. Both
    // real devices now exist; the protected seed is actually delivered.
    const senderRegistration=page.waitForResponse(r=>r.url().endsWith('/crypto/v1/devices')&&r.request().method()==='POST');
    const protectedSeed=page.waitForResponse(r=>r.url().endsWith('/crypto/v1/messages')&&r.request().method()==='POST');
    await composer.getByPlaceholder('Сообщение',{exact:true}).fill('Protected enrollment succeeds');
    await composer.getByRole('button',{name:'Отправить',exact:true}).click();
    expect((await senderRegistration).status()).toBe(201);
    expect((await protectedSeed).ok()).toBe(true);
    await expect(composer.getByPlaceholder('Сообщение',{exact:true})).toHaveValue('');
    await expect(recipientPage.locator('.message.received').filter({hasText:'Protected enrollment succeeds'})).toBeVisible();
    // Re-enter the actual dialog to load current readiness from server.
    await page.reload();await expect(page.locator(`[data-peer="${peer}"]`)).toBeVisible();
    await page.locator(`[data-peer="${peer}"]`).click();
    await expect(page.locator('.conversation-encryption__copy strong')).toHaveText('E2EE');
    await expect(composer.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
    let ordinaryFrames=0; // Attach to existing live socket without changing its behavior.
    await page.evaluate(()=>{
      const socket=document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.messenger.socket;
      const send=socket.send.bind(socket);window.__protectedOrdinaryFrames=0;
      socket.send=data=>{if(JSON.parse(data).action==='send_message')window.__protectedOrdinaryFrames++;return send(data);};
    });
    const preview=await prepareOversizedRecording(page,composer);
    const upload=page.waitForResponse(r=>/\/crypto\/v1\/attachments\/[^/]+$/.test(r.url())&&r.request().method()==='POST');
    const envelope=page.waitForResponse(r=>r.url().endsWith('/crypto/v1/messages')&&r.request().method()==='POST');
    await composer.getByRole('button',{name:'Отправить запись',exact:true}).click();
    const uploadResponse=await upload;expect(uploadResponse.status()).toBe(201);
    const uploaded=await uploadResponse.json();expect(Number(uploaded.ciphertext_size)).toBe(7*1024*1024+16);
    const response=await envelope;expect(response.ok()).toBe(true);const data=await response.json();
    expect(data.message?.uid).toBeTruthy();expect(data.duplicate).not.toBe(true);
    await expect(preview).toHaveCount(0);
    await expect(composer.locator('.composer__delivery')).toHaveCount(0);
    await expect(composer.locator('.composer__error')).toHaveCount(0);
    ordinaryFrames=await page.evaluate(()=>window.__protectedOrdinaryFrames);expect(ordinaryFrames).toBe(0);
    // Receiver decrypts the actual envelope. Check byte-for-byte known WAV size
    // and a valid header after downloading and decrypting the protected blob.
    await expect.poll(()=>recipientPage.evaluate(({me,uid})=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters['messenger/getConversation'](me).some(row=>row.uid===uid&&row.encrypted&&!row.e2ee_locked),{me,uid:data.message.uid})).toBe(true);
    const audio=recipientPage.locator('.media-message audio').last();
    await expect(audio).toHaveAttribute('src',/^blob:/,{timeout:30000});
    const decrypted=await audio.evaluate(async el=>{
      const blob=await(await fetch(el.src)).blob();const bytes=new Uint8Array(await blob.arrayBuffer());
      return {size:bytes.length,header:new TextDecoder().decode(bytes.subarray(0,4)),validBody:bytes.subarray(44).every(byte=>byte===128)};
    });
    expect(decrypted).toEqual({size:7*1024*1024,header:'RIFF',validBody:true});
    console.log('PROTECTED_VOICE_HTTP',JSON.stringify({raw:7*1024*1024,ciphertext:Number(uploaded.ciphertext_size),ordinaryFrames}));
  }finally{await recipientContext.close();}
});
