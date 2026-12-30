import { test, expect } from '@playwright/test';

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
  await expect(composer.locator('.composer-file img')).toBeVisible();
  await expect(composer.getByRole('alert')).toHaveCount(0);
  // Valid image stays selected when later document/video conflicts. No server
  // reject or loss of the valid image; warning belongs to this selection.
  for (const [name,mimeType] of [['fixture.pdf','application/pdf'],['fixture.mp4','video/mp4']]) {
    await picker.setInputFiles({name,mimeType,buffer:Buffer.from('synthetic')});
    await expect(composer.getByRole('alert')).toContainText('отдельными сообщениями');
    await expect(composer.locator('.composer-file')).toHaveCount(1);
  }
  { // Identical whole-frame regression on every configured browser/device.
    const before=roomFrames;
    // Exact UTF-8 (not JS string length): caption alone is >16 MiB with
    // serialization. Keep the existing valid photo and text in the real UI.
    const input=composer.getByPlaceholder('Сообщение',{exact:true});
    await input.evaluate(el=>{el.value='Ж'.repeat(8*1024*1024);el.dispatchEvent(new Event('input',{bubbles:true}));});
    await composer.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(composer.locator('.composer__error')).toContainText('16 МБ');
    expect(await input.evaluate(el=>el.value.length)).toBe(8*1024*1024);
    await expect(composer.locator('.composer-file')).toHaveCount(1);
    await expect(composer.locator('.composer__delivery')).toHaveCount(0);
    expect(roomFrames).toBe(before);expect(trace.socketClosed).toBe(false);
    expect(await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.chat.socket.readyState)).toBe(1);
  }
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

// Real authenticated Messenger socket; the self-conversation avoids sending
// anything to another person. Only the list fixture is overridden, not WS.
test('DM oversized complete wire never dispatches; valid photo ACK clears matching warning', async ({page},testInfo)=>{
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
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('DM photo fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  const user=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getUser);
  await page.route('**/api/messenger/dialogs',route=>route.fulfill({json:{status:'ok',dialogs:[{partner_id:user.uid,partner:{username:handle,display_name:'Self fixture'},last_message:'Fixture',unread_count:0}]}}));
  // Use the actual server's encryption policy and ACL for this own dialog.
  const messengerLink=page.locator('a[href="/messenger"]:visible').first();
  await expect(messengerLink).toBeVisible();
  await messengerLink.click();
  await expect(page).toHaveURL(/\/messenger$/);
  await page.locator(`[data-peer="${user.uid}"]`).click();
  const composer=page.locator('.composer'),input=composer.getByPlaceholder('Сообщение',{exact:true});
  await expect(input).toBeEnabled();
  const picker=composer.locator('input[type="file"]');
  const pdf=Buffer.alloc(6*1024*1024);pdf.write('%PDF-1.7');
  await picker.setInputFiles([{name:'first.pdf',mimeType:'application/pdf',buffer:pdf},{name:'second.pdf',mimeType:'application/pdf',buffer:pdf}]);
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.getByRole('alert')).toContainText('11 МБ');
  await composer.getByRole('button',{name:'Удалить файл'}).click();
  const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=8;c.getContext('2d').fillRect(0,0,8,8);return c.toDataURL('image/png').split(',')[1];}),'base64');
  await picker.setInputFiles([{name:'fixture.png',mimeType:'image/png',buffer:png},{name:'fixture.pdf',mimeType:'application/pdf',buffer:Buffer.from('fixture')}]);
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.getByRole('alert')).toContainText('отдельными сообщениями');
  const before=frames;
  await input.evaluate(el=>{el.value='Ж'.repeat(8*1024*1024);el.dispatchEvent(new Event('input',{bubbles:true}));});
  await composer.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect(composer.locator('.composer__error')).toContainText('16 МБ');
  expect(await input.evaluate(el=>el.value.length)).toBe(8*1024*1024);
  await expect(composer.locator('.composer-file')).toHaveCount(1);
  await expect(composer.locator('.composer__delivery')).toHaveCount(0);
  expect(frames).toBe(before);expect(closed).toBe(false);
  const direct=await page.evaluate(async()=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const me=store.getters.getUser.uid;
    try {await store.dispatch('messenger/sendPrivateMessage',{frontId:crypto.randomUUID(),receiver_uid:me,sender:{uid:me},content:'fixture',content_type:'image',media_metadata:{files:[{type:'image/png',url:'data:image/png;base64,'+'a'.repeat(16*1024*1024)}]}});return false;}
    catch(error){return error.localRejected===true && store.state.messenger.socket.readyState===1;}
  });
  expect(direct).toBe(true);expect(frames).toBe(before);expect(closed).toBe(false);
  await input.fill('dm photo fixture');
  await composer.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect.poll(()=>committed).toBe(true);
  await expect(composer.locator('.composer__delivery')).toHaveCount(0);
  await expect(composer.locator('.composer-file')).toHaveCount(0);
  await expect(composer.getByRole('alert')).toHaveCount(0);
  expect(frames).toBe(before+1);expect(closed).toBe(false);
});
