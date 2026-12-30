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
  const newPage = async handle => {
    const context = await browser.newContext({
      baseURL, timezoneId: 'Europe/Moscow',
      ...(testInfo.project.name === 'mobile-chromium' ? devices['Pixel 5'] : testInfo.project.name === 'iphone-webkit' ? devices['iPhone 13'] : {viewport:{width:1280,height:800}}),
      serviceWorkers: 'block',
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', error => pageErrors.push(error.message));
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
    const peer = await newPage(peerHandle);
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
    await expect(peer.getByRole('heading',{name:'Ответ недоступен'})).toBeVisible();
    await expect(peer.locator('.message')).toHaveCount(0);
    expect(joins).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally { await Promise.all(contexts.map(context => context.close())); }
});
