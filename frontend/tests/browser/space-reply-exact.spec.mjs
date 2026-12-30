import { devices, expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';

test('recipient follows an exact old Space reply from foreground and inbox; revoked access stays closed', async ({ browser, baseURL }, testInfo) => {
  test.setTimeout(150_000);
  const url = new URL(baseURL);
  expect(['127.0.0.1', 'localhost']).toContain(url.hostname);
  expect(process.env.DB_NAME).toBe('chat_browser_ci');
  expect(process.env.DB_HOST).toBe('127.0.0.1');
  expect(process.env.DEBUG).toMatch(/^true$/i);
  const contexts = [];
  const pageErrors = [];
  const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ownerHandle = 'pwreplya' + suffix;
  const peerHandle = 'pwreplyb' + suffix;
  const roomName = 'Exact reply ' + suffix;
  const parentText = 'Exact reply parent ' + suffix;
  const replyText = 'Exact reply message ' + suffix;
  const freshPage = async () => {
    const context = await browser.newContext({
      baseURL, timezoneId: 'Europe/Moscow',
      ...(testInfo.project.name === 'mobile-chromium' ? devices['Pixel 5'] : testInfo.project.name === 'iphone-webkit' ? devices['iPhone 13'] : {viewport:{width:1280,height:800}}),
      serviceWorkers: 'block',
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.message));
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
  const inbox = async page => {
    await page.locator('a[href="/notifications"]:visible').first().click();
    await expect(page).toHaveURL(/\/notifications$/);
    return page.locator('.notification-card').filter({hasText:'Ответ на ваше сообщение'});
  };
  const assertTarget = async (page, uid) => {
    await expect(page).toHaveURL(/\/spaces\/[^/?]+\?reply=[0-9a-f-]{36}$/);
    const row = page.locator('.message--notification-target[data-message-uid="'+uid+'"]');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(replyText);
    await expect(row).toBeFocused();
    await expect.poll(async () => {
      const box = await row.boundingBox();
      const stream = await page.locator('#chat-messages').boundingBox();
      return Boolean(box && stream && box.y + box.height > stream.y && box.y < stream.y + stream.height);
    }).toBe(true);

  };
  try {
    const owner = await newPage(ownerHandle);
    await owner.getByRole('button', {name:'Создать пространство'}).first().click();
    await owner.getByLabel('Название').fill(roomName);
    await owner.getByRole('dialog', {name:'Создать пространство'}).getByRole('button', {name:'Создать пространство'}).click();
    await expect(owner).toHaveURL(/\/spaces\/[^/?]+$/);
    const roomUid = new URL(owner.url()).pathname.split('/').pop();
    let peer = await newPage(peerHandle);
    await enter(peer);
    const parentUid = await send(peer,parentText);
    await expect(owner.locator('.message[data-message-uid="'+parentUid+'"]')).toContainText(parentText);
    await discover(peer);
    await peer.bringToFront();
    await owner.locator('.message[data-message-uid="'+parentUid+'"]').getByRole('button',{name:/Ответить на сообщение/}).click();
    await expect(owner.getByRole('button',{name:'Отменить ответ'})).toBeVisible();
    const replyUid = await send(owner,replyText);
    await peer.locator('.incoming-notice__open').filter({hasText:'Ответ на ваше сообщение'}).click();
    await assertTarget(peer, replyUid);
    const targetUrl = peer.url();
    // The sender has completed the scenario. Close their independent browser
    // context before the recipient continues through the durable inbox.
    await owner.context().close();
    contexts.splice(contexts.indexOf(owner.context()),1);
    await discover(peer);

    // Advance only this newly created synthetic room beyond the live 20-message window.
    execFileSync('python', ['-c', `
import os,sys,uuid,psycopg2
assert os.environ['DB_HOST']=='127.0.0.1' and os.environ['DB_NAME']=='chat_browser_ci'
room,handle,name,target,parent=sys.argv[1:]
assert handle.startswith('pwreplya') and name.startswith('Exact reply ')
with psycopg2.connect(host=os.environ['DB_HOST'],port=os.environ['DB_PORT'],dbname=os.environ['DB_NAME'],user=os.environ['DB_USER'],password=os.environ['DB_PASSWORD']) as conn:
 with conn.cursor() as c:
  c.execute("SELECT r.owner_uid,m.created_at FROM rooms r JOIN accounts a ON a.legacy_user_uid=r.owner_uid JOIN personas p ON p.account_uid=a.uid JOIN messages m ON m.room_uid=r.uid AND m.author_uid=r.owner_uid WHERE r.uid=%s AND r.name=%s AND p.handle=%s AND m.uid=%s AND m.reply_to_uid=%s",(room,name,handle,target,parent))
  owner,created=c.fetchone()
  for i in range(25):
   c.execute("INSERT INTO messages (uid,content_type,text,created_at,room_uid,author_uid) VALUES (%s,'text',%s,%s + %s * interval '1 millisecond',%s,%s)",(str(uuid.uuid4()),'Recent fixture '+str(i),created,i+1,room,owner))
`,roomUid,ownerHandle,roomName,replyUid,parentUid], {stdio:'pipe'});
    const card = await inbox(peer);
    await card.click();
    await assertTarget(peer, replyUid);
    await expect(peer).toHaveURL(targetUrl);
    await expect(peer.locator('.reply-context-note')).toBeVisible();
    await expect(peer.locator('.message').first()).toHaveAttribute('data-message-uid',replyUid);
    await expect(peer.locator('.message').filter({hasText:'Recent fixture 24'})).toBeAttached();
    // A user choosing the latest messages releases the notification anchor.
    const stream = peer.locator('#chat-messages');
    await stream.focus();
    await stream.press('End');
    const targetOutside = async () => {
      const row = await peer.locator('.message--notification-target').boundingBox();
      const bounds = await stream.boundingBox();
      return row.y + row.height <= bounds.y;
    };
    await expect.poll(targetOutside).toBe(true);
    const viewport = peer.viewportSize();
    await peer.setViewportSize({...viewport,height:viewport.height-100});
    await expect.poll(targetOutside).toBe(true);

    await discover(peer);

    const delayedCard = await inbox(peer);
    let arrive, release, completed;
    const arrived = new Promise(resolve => { arrive=resolve; });
    const gate = new Promise(resolve => { release=resolve; });
    const finished = new Promise(resolve => { completed=resolve; });
    const pattern = '**/api/notifications/v1/*/space-reply?*';
    await peer.route(pattern, async route => {
      try {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        arrive();
        await gate;
        await route.fulfill({response}).catch(error => {
          if (!/cancel|abort|closed|invalid interception|not found/i.test(error.message)) throw error;
        });
      } finally { completed(); }
    });
    try {
      await delayedCard.click();
      await arrived;
      await discover(peer);
    } finally { release(); }
    await finished;
    await peer.unroute(pattern);
    await expect(peer).toHaveURL(/\/$/);
    await expect(peer.locator('.message--notification-target')).toHaveCount(0);
    await expect(peer.locator('body')).not.toContainText(replyText);

    // Re-open the exact same OS destination after a fresh authentication
    // context. Only an authenticated notification owner may resolve it.
    const notificationUid = new URL(targetUrl).searchParams.get('reply');
    const readState = (reset=false) => execFileSync('python',['-c',`
import os,sys,psycopg2
assert os.environ['DB_HOST']=='127.0.0.1' and os.environ['DB_NAME']=='chat_browser_ci'
room,handle,notice,reset=sys.argv[1:]
assert handle.startswith('pwreplyb')
with psycopg2.connect(host=os.environ['DB_HOST'],port=os.environ['DB_PORT'],dbname=os.environ['DB_NAME'],user=os.environ['DB_USER'],password=os.environ['DB_PASSWORD']) as conn:
 with conn.cursor() as c:
  c.execute("SELECT n.read_at FROM user_notifications n JOIN personas p ON p.account_uid=n.account_uid WHERE n.uid=%s AND n.context_room_uid=%s AND n.kind='space_reply' AND p.handle=%s",(notice,room,handle))
  row=c.fetchone()
  assert row is not None
  if reset=='true':
   c.execute("UPDATE user_notifications SET read_at=NULL WHERE uid=%s",(notice,))
  print('read' if row[0] else 'unread')
`,roomUid,peerHandle,notificationUid,String(reset)],{encoding:'utf8'}).trim();
    await expect.poll(()=>readState()).toBe('read');
    readState(true); // Synthetic unread notice, no provider or delivery ledger.
    const originalContext=peer.context();
    await originalContext.close();
    contexts.splice(contexts.indexOf(originalContext),1);
    const loginFromDestination = async handle => {
      const page = await freshPage();
      await page.goto(targetUrl); // The real destination carried by the OS notification.
      await expect(page).toHaveURL(/\/login\?/);
      expect(new URL(page.url()).searchParams.get('reply')).toBe(notificationUid);
      expect(new URL(page.url()).searchParams.get('replyRoom')).toBe(roomUid);
      await expect(page.locator('body')).not.toContainText(replyText);
      await page.getByLabel('Логин или email').fill(handle);
      await page.getByLabel('Пароль').fill('BrowserGate-2026!');
      await page.getByRole('button',{name:'Войти',exact:true}).click();
      await expect(page).toHaveURL(targetUrl);
      return page;
    };
    const wrongAccount=await loginFromDestination(ownerHandle);
    await expect(wrongAccount.getByRole('heading',{name:'Сообщение недоступно'})).toBeVisible();
    await expect(wrongAccount.locator('.message')).toHaveCount(0);
    expect(readState()).toBe('unread');
    const wrongContext=wrongAccount.context();
    await wrongContext.close();
    contexts.splice(contexts.indexOf(wrongContext),1);
    peer=await loginFromDestination(peerHandle);
    await assertTarget(peer,replyUid);
    await expect.poll(()=>readState()).toBe('read');
    await discover(peer);

    await enter(peer);
    await peer.getByRole('button', {name:'Открыть информацию о пространстве'}).click();
    peer.once('dialog', dialog => dialog.accept());
    const left = peer.waitForResponse(response => response.request().method()==='DELETE' && response.url().endsWith('/membership'));
    await peer.getByRole('button',{name:'Покинуть пространство'}).click();
    expect((await left).ok()).toBe(true);
    await expect(peer).toHaveURL(/\/$/);
    const joins=[];
    peer.on('request', req => { if(req.method()==='POST' && req.url().endsWith('/join')) joins.push(req.url()); });
    await (await inbox(peer)).click();
    await expect(peer.getByRole('heading',{name:'Сообщение недоступно'})).toBeVisible();
    await expect(peer.locator('.message')).toHaveCount(0);
    expect(joins).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});

// CDP can dispatch an actual PushEvent into the installed worker without any
// push provider. Headless Shell cannot grant real Notification permission or
// emulate a trusted OS click; display/click boundaries are tested separately
// by running the same worker's handlers in the deterministic VM regression.
test('installed worker validates exact destinations and forwards focused synthetic Push privately', async ({ browser, baseURL }) => {
  test.skip(browser.browserType().name() !== 'chromium', 'CDP PushEvent injection is Chromium-only; all engines execute the real login/ACL route above');
  test.setTimeout(60_000);
  const origin=new URL(baseURL).origin;
  expect(['127.0.0.1','localhost']).toContain(new URL(baseURL).hostname);
  const context=await browser.newContext({baseURL,serviceWorkers:'allow'});
  try {
    const page=await context.newPage();
    const cdp=await context.newCDPSession(page);
    let registrationId;
    cdp.on('ServiceWorker.workerRegistrationUpdated', event => {
      const row=event.registrations.find(r=>r.scopeURL===origin+'/'&&!r.isDeleted);
      if(row) registrationId=row.registrationId;
    });
    await cdp.send('ServiceWorker.enable');
    await page.goto('/login');
    await page.evaluate(async()=>{ await navigator.serviceWorker.ready; });
    await expect.poll(()=>registrationId).toBeTruthy();
    await expect.poll(()=>page.evaluate(()=>Boolean(navigator.serviceWorker.controller))).toBe(true);
    await page.bringToFront();
    await expect.poll(()=>page.evaluate(()=>document.visibilityState==='visible' && document.hasFocus())).toBe(true);
    const worker=context.serviceWorkers()[0];
    const room=crypto.randomUUID(), notice=crypto.randomUUID();
    const exact=`/spaces/${room}?reply=${notice}`;
    const payload={type:'space_reply',title:'Synthetic reply',body:'Generic',tag:'push-exact-fixture',room_uid:room,url:exact};
    const destination=await worker.evaluate(url=>safePushUrl(url),exact);
    expect(destination).toBe(exact);
    expect(await worker.evaluate(url=>safePushUrl(url),`/spaces/${room}`)).toBe('/notifications');
    expect(await worker.evaluate(url=>safePushUrl(url),'/\\evil.example')).toBe('/messenger');
    await page.evaluate(()=>{
      window.__pushFixtureEvents=[];
      navigator.serviceWorker.addEventListener('message', e=> {
        if(e.data?.type==='pubchat:push-received') window.__pushFixtureEvents.push(e.data);
      });
    });
    await cdp.send('ServiceWorker.deliverPushMessage',{origin,registrationId,data:JSON.stringify(payload)});
    await expect.poll(()=>page.evaluate(()=>window.__pushFixtureEvents)).toEqual([
      {type:'pubchat:push-received',eventType:'space_reply',roomUid:room},
    ]);
    // Follow the actual worker's validated URL, without claiming physical click.
    await page.goto(destination);
    await expect(page).toHaveURL(/\/login\?/);
    expect(new URL(page.url()).searchParams.get('reply')).toBe(notice);
    expect(new URL(page.url()).searchParams.get('replyRoom')).toBe(room);
    await expect(page.locator('.message')).toHaveCount(0);
    await cdp.detach();
  } finally {await context.close();}
});
