import { devices, expect, test } from '@playwright/test';

test('explicit Space mention consent controls durable foreground and exact owned inbox; no autojoin after revoke or block', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(150_000);
  const url = new URL(baseURL);
  expect(['127.0.0.1', 'localhost']).toContain(url.hostname);
  expect(process.env.DB_NAME).toBe('chat_browser_ci');
  expect(process.env.DB_HOST).toBe('127.0.0.1');
  expect(process.env.DEBUG).toMatch(/^true$/i);
  const contexts = [];
  const pageErrors = [];
  const frames = [];
  const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ownerHandle = 'pwmentiona' + suffix;
  const peerHandle = 'pwmentionb' + suffix;
  const roomName = 'Mention fixture ' + suffix;
  const freshPage = async () => {
    const context = await browser.newContext({
      baseURL, timezoneId: 'Europe/Moscow',
      ...(testInfo.project.name === 'mobile-chromium' ? devices['Pixel 5'] : testInfo.project.name === 'iphone-webkit' ? devices['iPhone 13'] : {viewport:{width:1280,height:800}}),
      serviceWorkers: 'block',
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('websocket', ws => ws.on('framereceived', ({payload}) => {
      try { frames.push({page, data:JSON.parse(payload.toString())}); } catch {}
    }));
    return page;
  };
  const newPage = async handle => {
    const page = await freshPage();
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Reply fixture');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button', {name:'Продолжить'}).click();
    await page.getByLabel('Пароль', {exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button', {name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    return page;
  };
  const discover = async page => {
    const back = page.getByRole('button', {name:'Назад к пространствам'});
    if (await back.isVisible()) await back.click();
    else await page.locator('a[href="/"]:visible').first().click();
    await expect(page).toHaveURL(/\/$/);
  };
  const enter = async page => {
    const search=page.getByPlaceholder('Тема, название или атмосфера');
    await search.fill(roomName);
    await search.press('Enter');
    await page.locator('.space-card').filter({hasText:roomName}).locator('.space-card__action').click();
    await expect(page).toHaveURL(/\/spaces\/[^/?]+$/);
    await expect(page.getByPlaceholder('Сообщение', {exact:true})).toBeEnabled();
  };
  const send = async (page, message) => {
    await page.getByPlaceholder('Сообщение', {exact:true}).fill(message);
    await page.getByRole('button', {name:'Отправить', exact:true}).click();
    const row = page.locator('.message').filter({hasText:message});
    await expect(row).toHaveAttribute('data-message-uid', /^[0-9a-f-]{36}$/);
    return row.getAttribute('data-message-uid');
  };

  const title='Вас упомянули в пространстве';
  const inbox = async page => {
    await page.locator('a[href="/notifications"]:visible').first().click();
    await expect(page).toHaveURL(/\/notifications$/);
    return page.locator('.notification-card').filter({hasText:title});
  };
  const rawNotices = (page, type) => frames.filter(item=>item.page===page && item.data.type===type).map(item=>item.data);
  // One canonical inbox UID, even if the existing multi-socket transport
  // delivers the same frame through more than one live socket.
  const notices = (page, type) => [...new Map(rawNotices(page,type).map(data=>[data.notification_uid || data.message_uid,data])).values()];
  try {
    const owner=await newPage(ownerHandle);
    await owner.getByRole('button',{name:'Создать пространство'}).first().click();
    await owner.getByLabel('Название').fill(roomName);
    await owner.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
    await expect(owner).toHaveURL(/\/spaces\/[^/?]+$/);
    const roomUid=new URL(owner.url()).pathname.split('/').pop();
    const peer=await newPage(peerHandle);
    await enter(peer);
    const parentText='Parent '+suffix;
    const parentUid=await send(peer,parentText);
    await expect(owner.locator('.message[data-message-uid="'+parentUid+'"]')).toContainText(parentText);
    await discover(peer);
    let cards=await inbox(peer);
    const consent=peer.getByRole('checkbox',{name:/Упоминания внутри PubChat/});
    await expect(consent).toBeEnabled();
    await expect(consent).not.toBeChecked();
    const offUid=await send(owner,'Opt out @'+peerHandle);
    await expect.poll(()=>notices(peer,'space_message_notification').some(n=>n.message_uid===offUid)).toBe(true);
    await expect(cards).toHaveCount(0);
    expect(notices(peer,'space_mention_notification')).toHaveLength(0);
    const saved=peer.waitForResponse(r=>r.request().method()==='PATCH' && r.url().endsWith('/message-preferences'));
    await consent.check();
    expect((await saved).ok()).toBe(true);
    await expect(consent).toBeChecked();
    await discover(peer);
    await peer.bringToFront();
    const text='Mention @'+peerHandle+' @'+peerHandle.toUpperCase()+' @'+ownerHandle;
    const msgUid=await send(owner,text);
    await expect.poll(()=>notices(peer,'space_mention_notification').length).toBe(1);
    expect(notices(peer,'space_message_notification').some(n=>n.message_uid===msgUid)).toBe(false);
    const notice=notices(peer,'space_mention_notification')[0];
    await testInfo.attach('addressed-transport',{body:JSON.stringify({frames:rawNotices(peer,'space_mention_notification').length,
      distinct: notices(peer,'space_mention_notification').length}),contentType:'application/json'});
    expect(Object.keys(notice).sort()).toEqual(['created_at','notification_uid','room_uid','title','type']);
    await peer.locator('.incoming-notice__open').filter({hasText:title}).click();
    await expect(peer).toHaveURL(new RegExp('/spaces/'+roomUid+'\\?reply='+notice.notification_uid+'$'));
    const target=peer.locator('.message--notification-target[data-message-uid="'+msgUid+'"]');
    await expect(target).toContainText(text);
    await expect(target).toBeFocused();
    await discover(peer);
    cards=await inbox(peer);
    await expect(cards).toHaveCount(1);

    // Explicit reply to the same recipient wins over an @mention.
    await owner.locator('.message[data-message-uid="'+parentUid+'"]').getByRole('button',{name:/Ответить на сообщение/}).click();
    await expect(owner.getByRole('button',{name:'Отменить ответ'})).toBeVisible();
    await send(owner,'Reply @'+peerHandle);
    await expect.poll(()=>notices(peer,'space_reply_notification').length).toBe(1);
    expect(notices(peer,'space_mention_notification')).toHaveLength(1);
    await expect(cards).toHaveCount(1);
    const senderContext=owner.context();
    await senderContext.close();
    contexts.splice(contexts.indexOf(senderContext),1);

    // Membership revoke first, then explicit normal rejoin is allowed.
    await discover(peer);
    await enter(peer);
    await peer.getByRole('button',{name:'Открыть информацию о пространстве'}).click();
    peer.once('dialog',dialog=>dialog.accept());
    const left=peer.waitForResponse(r=>r.request().method()==='DELETE' && r.url().endsWith('/membership'));
    await peer.getByRole('button',{name:'Покинуть пространство'}).click();
    expect((await left).ok()).toBe(true);
    await expect(peer).toHaveURL(/\/$/);
    const joins=[];
    peer.on('request',req=>{if(req.method()==='POST'&&req.url().endsWith('/join')) joins.push(req.url());});
    await (await inbox(peer)).click();
    await expect(peer.getByRole('heading',{name:'Сообщение недоступно'})).toBeVisible();
    await expect(peer.locator('.message')).toHaveCount(0);
    expect(joins).toEqual([]);
    await discover(peer);
    await enter(peer);
    await discover(peer);

    // Existing real social block action prevents resolution even after rejoin.
    await peer.locator('a[href="/people"]:visible').first().click();
    const search=peer.getByPlaceholder('Имя, @handle или интересы');
    await search.fill(ownerHandle); await search.press('Enter');
    const card=peer.locator('.person-card').filter({hasText:'@'+ownerHandle});
    await card.getByRole('button',{name:'Заблокировать пользователя'}).click();
    await expect(peer.locator('.notice')).toContainText('Пользователь заблокирован');
    const countBefore=joins.length;
    await (await inbox(peer)).click();
    await expect(peer.getByRole('heading',{name:'Сообщение недоступно'})).toBeVisible();
    await expect(peer.locator('.message')).toHaveCount(0);
    expect(joins).toHaveLength(countBefore);
    expect(pageErrors).toEqual([]);
  } finally { await Promise.all(contexts.map(context=>context.close())); }
});

// Delay only the client-side existing dedupe action, not auth or any API.
// Both accounts are genuinely registered, and the SPA survives the logout.
test('late addressed frame cannot cross an actual Account switch', async ({page, baseURL}) => {
  test.setTimeout(75_000);
  expect(['127.0.0.1','localhost']).toContain(new URL(baseURL).hostname);
  expect(process.env.DB_NAME).toBe('chat_browser_ci');
  expect(process.env.DB_HOST).toBe('127.0.0.1');
  expect(process.env.DEBUG).toMatch(/^true$/i);
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  const suffix=Date.now().toString(36)+Math.random().toString(36).slice(2,6);
  const register=async handle=>{
    await page.getByLabel('Как вас называть?').fill('Mention race fixture');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.persona-trigger')).toBeVisible();
  };
  await page.goto('/registration');
  await register('pwmentionra'+suffix);
  const delayed=await page.evaluate(()=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const id=crypto.randomUUID(), room=crypto.randomUUID(), key='notifications/recordReplyNotice';
    const original=store._actions[key];
    let release, reached=false;
    const gate=new Promise(resolve=>{release=resolve;});
    store._actions[key]=original.map(action=>async uid=>{
      const result=await action(uid);
      if(uid===id){reached=true; await gate;}
      return result;
    });
    const oldAccount=store.getters.getUser.uid;
    const completion=store.dispatch('messenger/handleMessengerMessage',{
      type:'space_mention_notification',notification_uid:id,room_uid:room,
      title:'Вас упомянули в пространстве',created_at:new Date().toISOString(),
    });
    window.__mentionRace={id,room,oldAccount,release,completion,original,key,get reached(){return reached;}};
    return {id,oldAccount};
  });
  await expect.poll(()=>page.evaluate(()=>window.__mentionRace?.reached)).toBe(true);
  await expect(page.locator('.route-progress')).toHaveCount(0);
  const trigger=page.locator('.persona-trigger');
  await trigger.focus(); await trigger.press('Enter');
  const logout=page.getByRole('menuitem',{name:'Выйти'});
  await expect(logout).toBeVisible();
  await logout.focus(); await logout.press('Enter');
  await expect(page).toHaveURL(/\/login$/);
  await page.locator('.auth-card a[href="/registration"]').click();
  await expect(page).toHaveURL(/\/registration$/);
  await register('pwmentionrb'+suffix);
  const result=await page.evaluate(async()=>{
    const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    const race=window.__mentionRace;
    if(!race?.reached) throw new Error('SPA or race gate unexpectedly reset');
    const nextAccount=store.getters.getUser.uid;
    race.release();
    try {await race.completion;} finally {store._actions[race.key]=race.original;}
    return {nextAccount,oldAccount:race.oldAccount,leaked:store.getters['messenger/getNotifications'].some(n=>n.serverNotificationUid===race.id)};
  });
  expect(result.oldAccount).toBe(delayed.oldAccount);
  expect(result.nextAccount).not.toBe(result.oldAccount);
  expect(result.leaked).toBe(false);
  await expect(page.locator('.incoming-notice__open').filter({hasText:'Вас упомянули в пространстве'})).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  expect(errors).toEqual([]);
});
