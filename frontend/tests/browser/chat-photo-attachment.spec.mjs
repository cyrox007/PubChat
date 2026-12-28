import { test, expect } from '@playwright/test';

// Real built Vue composer, same-origin local PostgreSQL/WS stack. Never send
// files to production. Linux WebKit is Safari-like, not native iOS Photos.
test('photo composer rejects unsupported inputs, sends PNG and shows precise WS upload error', async ({page}, testInfo) => {
  const base = new URL(process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173');
  expect(['127.0.0.1','localhost']).toContain(base.hostname);
  let frontId;
  const trace = { outgoing: null, response: null, socketClosed: false, pageErrors: 0 };
  page.on('pageerror', () => trace.pageErrors++);
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/v2/rooms/')) return;
    socket.on('close', () => trace.socketClosed = true);
    socket.on('framesent', ({payload}) => {
      try {
        const frame = JSON.parse(payload);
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
