import { test, expect } from '@playwright/test';

const password = 'BrowserGate-2026!';
const baseURL = process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173';
const realRequired = process.env.PUBCHAT_BROWSER_E2EE_POLICY === 'required';

const register = async (page, label) => {
  const handle = 'pwmode' + Date.now().toString(36) + Math.random().toString(36).slice(2,7);
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill(label);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill(password);
  await page.getByLabel('Повторите пароль').fill(password);
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page.locator('.persona-trigger')).toBeVisible();
  const uid = await page.evaluate(() => document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getUser.uid);
  // Only these synthetic accounts opt into contact from the other fixture.
  await page.goto('/profile/' + uid);
  await page.getByRole('button',{name:'Настроить образ'}).click();
  await page.getByLabel('Кто может начинать личный диалог').selectOption('everyone');
  await page.getByRole('button',{name:'Сохранить изменения'}).click();
  await expect(page.getByText('Изменения сохранены.',{exact:true})).toBeVisible();
  return uid;
};

const openDialog = async (page, uid) => {
  await page.goto('/profile/' + uid);
  await page.getByRole('button',{name:'Написать'}).click();
  await expect(page).toHaveURL(/\/messenger$/);
  await expect(page.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
};

test('ordinary Messenger follows confirmed policy; required E2EE never falls back to plaintext', async ({ browser }, testInfo) => {
  test.skip(!['chromium','webkit','chrome','edge','iphone-webkit'].includes(testInfo.project.name), 'Real desktop policy regression');
  test.setTimeout(120000);
  expect(['127.0.0.1','localhost']).toContain(new URL(baseURL).hostname);
  // Service worker behavior is covered elsewhere; block it only in these
  // contexts so the synthetic policy counterexample below is observable on
  // every engine. All ordinary account, profile, WebSocket and DB I/O is real.
  const a = await browser.newContext({baseURL, serviceWorkers:'block'});
  const b = await browser.newContext({baseURL, serviceWorkers:'block'});
  const sender = await a.newPage(), receiver = await b.newPage();
  for (const page of [sender, receiver]) { page.setDefaultTimeout(10000);page.setDefaultNavigationTimeout(15000); }
  let plaintextFrames = 0, deviceRegistrations = 0;
  sender.on('websocket', socket => {
    if (!socket.url().includes('/ws/v2/messenger')) return;
    socket.on('framesent', ({payload}) => {
      try { if (JSON.parse(payload).action === 'send_message') plaintextFrames++; } catch {}
    });
  });
  sender.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/api/crypto/v1/devices')) deviceRegistrations++;
  });
  try {
    const [senderUid, receiverUid] = await Promise.all([
      register(sender,'Policy sender fixture'), register(receiver,'Policy recipient fixture'),
    ]);
    await Promise.all([openDialog(sender,receiverUid),openDialog(receiver,senderUid)]);
    const input=sender.getByPlaceholder('Сообщение',{exact:true});
    const policyPath=`**/api/messenger/conversations/${receiverUid}/encryption`;
    if (!realRequired) {
      // Server policy normally returns plaintext for new dialogs; verify
      // authoritative response and actual saved message under two identities.
      const policyResponse=sender.waitForResponse(r=>r.url().includes(`/messenger/conversations/${receiverUid}/encryption`)&&r.request().method()==='GET');
      await input.fill('Ordinary synthetic message');
      await sender.getByRole('button',{name:'Отправить',exact:true}).click();
      const p=await (await policyResponse).json();
      expect(p.encryption.effective_mode).toBe('plaintext');
      await expect(input).toHaveValue('');
      await expect(sender.locator('.message.sent').filter({hasText:'Ordinary synthetic message'})).toHaveCount(1);
      await expect(receiver.locator('.message.received').filter({hasText:'Ordinary synthetic message'})).toBeVisible();
      await receiver.reload();
      await expect(receiver.locator('.persona-trigger')).toBeVisible();
      await expect(receiver.locator('.dm-shell .connection-chip--connected')).toBeVisible();
      await receiver.locator(`[data-peer="${senderUid}"]`).click();
      await expect(receiver.locator('.message.received').filter({hasText:'Ordinary synthetic message'})).toHaveCount(1);
      expect(plaintextFrames).toBe(1);
      expect(deviceRegistrations).toBe(0);
    }

    // Default CI reuses its optional server; only the response for this
    // pair is controlled to demonstrate a policy change/required E2EE.
    // The local required-policy run omits this override completely.
    let override = {system_policy:'required',effective_mode:'e2ee',peer_crypto_devices:0,crypto_ready:false};
    if (!realRequired) await sender.route(policyPath, route => route.fulfill({json:{encryption:override}}));

    const before = plaintextFrames;
    await sender.evaluate(() => {
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      window.__oldPolicyFixtureSocket=store.state.messenger.socket;
      window.__oldPolicyFixtureSocket.close(1000);
    });
    await expect.poll(()=>sender.evaluate(()=>{
      const state=document.querySelector('#app').__vue_app__.config.globalProperties.$store.state.messenger;
      return state.socket && state.socket!==window.__oldPolicyFixtureSocket && state.connectionState==='connected';
    }),{timeout:20000}).toBe(true);
    const retryBlocked = await sender.evaluate(async ({senderUid,receiverUid}) => {
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      const frontId=crypto.randomUUID();
      const outgoing={action:'send_message',receiver_uid:receiverUid,sender:{uid:senderUid},frontId,content:'Never replay plaintext',content_type:'text'};
      store.commit('messenger/ADD_MESSAGE',{userId:receiverUid,message:{...outgoing,outgoing,uid:null,sender_uid:senderUid,status:'uncertain',isCurrentUser:true}});
      try { await store.dispatch('messenger/retryPrivateMessage',{peerUid:receiverUid,frontId}); return false; }
      catch { return true; }
    },{senderUid,receiverUid});
    expect(retryBlocked).toBe(true);
    expect(plaintextFrames).toBe(before);

    if (!realRequired) {
      override={system_policy:'required',effective_mode:'plaintext'}; // inconsistent, must fail closed
      const rejected=await sender.evaluate(async ({senderUid,receiverUid})=>{
        const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
        try { await store.dispatch('messenger/sendPrivateMessage',{receiver_uid:receiverUid,sender:{uid:senderUid},frontId:crypto.randomUUID(),content:'Never send on inconsistent policy',content_type:'text'});return false; }
        catch {return true;}
      },{senderUid,receiverUid});
      expect(rejected).toBe(true);expect(plaintextFrames).toBe(before);
      override={system_policy:'required',effective_mode:'e2ee',peer_crypto_devices:0,crypto_ready:false};
    }

    const requiredResponse=sender.waitForResponse(r=>r.url().includes(`/messenger/conversations/${receiverUid}/encryption`)&&r.request().method()==='GET');
    await input.fill('Required encrypted draft');
    await sender.getByRole('button',{name:'Отправить',exact:true}).click();
    expect((await (await requiredResponse).json()).encryption.effective_mode).toBe('e2ee');
    await expect(sender.locator('.composer [role=alert]')).toBeVisible({timeout:30000});
    await expect(input).toHaveValue('Required encrypted draft');
    expect(plaintextFrames).toBe(before);
    await expect(receiver.locator('.message').filter({hasText:'Required encrypted draft'})).toHaveCount(0);
  } finally { await Promise.all([a.close(),b.close()]); }
});
