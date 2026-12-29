import { expect, test } from '@playwright/test';

// Read the whole row in one frame; viewport resize is applied asynchronously
// by the chat viewport composable. Comparing separately captured bounding
// boxes could compare the bar at the old height to controls at the new height.
async function assertComposerRow(page, width, height, count) {
  const bar = page.locator('.composer__bar');
  await expect(bar).toBeVisible();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect.poll(() => bar.evaluate((element, expected) => {
    const row = element.getBoundingClientRect();
    const controls = [...element.querySelectorAll('.icon-btn')].map(button => button.getBoundingClientRect());
    return {
      viewport: innerWidth === expected.width && innerHeight === expected.height,
      count: controls.length,
      singleRow: row.height <= 46,
      withinViewport: row.top >= -1 && row.bottom <= innerHeight + 1 && row.left >= -1 && row.right <= innerWidth + 1,
      targets: controls.every(box => box.width >= 43.9 && box.height >= 43.9),
      contained: controls.every(box => box.top >= row.top - 1 && box.bottom <= row.bottom + 1 &&
        box.left >= row.left - 1 && box.right <= row.right + 1),
    };
  }, { width,height })).toEqual({viewport:true,count,singleRow:true,withinViewport:true,targets:true,contained:true});
}

// Real app and authenticated synthetic account. Dialog list is a bounded test
// response, not an actual send or production data. Message state is mounted
// through the same existing Vuex fixture as the PWA regression.
test('desktop chat list/detail, readable controls and isolated text draft', async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'Desktop screenshot matrix on Chromium; mobile engines run PWA regression');
  test.setTimeout(120000);
  const context = await browser.newContext({ baseURL:process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173', viewport:{width:1440,height:900} });
  const page = await context.newPage();
  let releaseMode = () => {};
  const baseline = process.env.PUBCHAT_UX_BASELINE === '1';
  const shot = name => page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-${name}.png`)});
  try {
    await page.goto('/registration');
    const handle = 'pwux' + Date.now().toString(36);
    await page.getByLabel('Как вас называть?').fill('UX synthetic');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button', {name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button',{name:'Создать пространство'}).first().click();
    await page.getByLabel('Название').fill('Дизайн PubChat — тест');
    await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
    await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
    await expect(page.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
    await page.evaluate(() => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      for(let n=0;n<9;n++) store.commit('chat/addMessage',{frontId:'ux-space-'+n,content:'Тест сообщения пространства '+n,content_type:'text',isCurrentUser:n%2===0,status:'sent',sender:{uid:n%2===0?store.getters.getUser.uid:'fixture',name:n%2===0?'Вы':'Участник'},created_at:new Date(1700000000000+n*1000).toISOString()});
    });
    await expect(page.locator('.message-stream .message')).toHaveCount(9);
    for (const [width,height] of [[1280,720],[1366,768],[1440,900],[1920,1080]]) {
      await page.setViewportSize({width,height});
      await expect(page.locator('.desktop-nav')).toBeVisible();
      if (!baseline) {
        await expect(page.locator('.space-panel')).toBeHidden();
        await expect(page.getByRole('button',{name:'Назад к пространствам'})).toBeHidden();
      }
      await expect(page.getByRole('heading',{name:'Дизайн PubChat — тест'})).toBeVisible();
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
      await shot(`space-desktop-${width}`);
    }
    for (const width of [320,344,390,430]) { await page.setViewportSize({width,height:844}); await expect(page.locator('.space-shell')).toBeVisible(); await shot(`space-mobile-${width}`); }
    await page.setViewportSize({width:1440,height:900});
    if (!baseline) {
    await page.getByRole('button',{name:'Открыть информацию о пространстве'}).click();
    await expect(page.locator('.space-panel')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.space-panel')).toBeHidden();
    await expect(page.getByRole('button',{name:'Открыть информацию о пространстве'})).toBeFocused();
    }
    const peers = ['00000000-0000-4000-8000-000000000111','00000000-0000-4000-8000-000000000222'];
    await page.route('**/api/messenger/dialogs', route=>route.fulfill({json:{status:'ok',dialogs:[{partner_id:peers[0],partner:{display_name:'Анна — тест',username:'anna'},last_message:'Макеты готовы',unread_count:2},{partner_id:peers[1],partner:{display_name:'Дмитрий — тест',username:'dmitry'},last_message:'Спасибо',unread_count:0}]}}));
    let modeStarted = false;
    const modeHold = new Promise(resolve => { releaseMode = resolve; });
    await page.route('**/api/messenger/conversations/*/encryption', async route => {
      const peerA = route.request().url().includes(peers[0]);
      if (route.request().method() === 'PUT') {
        modeStarted = true;
        await modeHold;
        await route.fulfill({json:{encryption:{effective_mode:'e2ee',system_policy:'optional',can_change:true,can_enable_e2ee:true,crypto_ready:false}}});
        return;
      }
      await route.fulfill({json:{encryption:{effective_mode:'plaintext',system_policy:peerA?'optional':'disabled',can_change:peerA,can_enable_e2ee:peerA,crypto_ready:false}}});
    });
    await page.locator('.desktop-nav a[href="/messenger"]').click();
    await expect(page.locator('.conversation-card')).toHaveCount(2);
    if(!baseline){
    await page.getByRole('button',{name:'Непрочитанные'}).click();
    await expect(page.locator('.conversation-card')).toHaveCount(1);
    await page.getByRole('button',{name:'Все',exact:true}).click();
    await expect(page.locator('.conversation-card')).toHaveCount(2);
    }
    // Actual list entry and local draft switching; no message sent.
    await page.locator('.conversation-card').first().click();
    await expect(page.getByText('Обычный',{exact:true}).first()).toBeVisible();
    const input=page.getByPlaceholder('Сообщение',{exact:true});
    await expect(input).toBeEnabled();
    if (!baseline) {
    await input.fill('Не отправленный текст А');
    await page.getByRole('button',{name:'E2EE',exact:true}).click();
    await expect.poll(()=>modeStarted).toBe(true);
    await page.locator('.conversation-card').nth(1).click();
    await expect(page.locator('.conversation-encryption__copy strong')).toHaveText('Обычный');
    const lateResponse = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().includes(peers[0]));
    releaseMode();
    await (await lateResponse).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    // The late response belongs to A; it must not masquerade as B’s mode.
    await expect(page.locator('.conversation-encryption__copy strong')).toHaveText('Обычный');
    await expect(input).toHaveValue('');
    await input.fill('Не отправленный текст Б');
    await page.locator('.conversation-card').first().click();
    await expect(input).toHaveValue('Не отправленный текст А');
    }
    await page.evaluate(peer=>{
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      for(let n=0;n<9;n++)store.commit('messenger/ADD_MESSAGE',{userId:peer,message:{frontId:'ux-dm-'+n,content:'Тестовое личное сообщение '+n,content_type:'text',status:'sent',isCurrentUser:n%2===0,is_read:true,created_at:new Date(1700000000000+n*1000).toISOString()}});
    },peers[0]);
    await expect(page.locator('.dm-stream .message')).toHaveCount(9);
    if (!baseline) {
      await expect(page.locator('.dm-conversation__header .call-launcher button')).toHaveCount(2);
      await expect(page.locator('.call-launcher')).toHaveCount(1);
      await expect(page.locator('.dm-conversation .live-presence')).toHaveCount(0);
    }
    for(const [width,height] of [[1280,720],[1366,768],[1440,900],[1920,1080]]){
      await page.setViewportSize({width,height});
      await expect(page.locator('.desktop-nav')).toBeVisible();
      await expect(page.locator('.dm-list')).toBeVisible();
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
      if (!baseline) {
      const privacy=await page.locator('.dm-privacy').boundingBox(), stream=await page.locator('.dm-stream').boundingBox();
      expect(privacy.y+privacy.height).toBeLessThanOrEqual(stream.y+2);
      }
      await shot(`dm-desktop-${width}`);
    }
    await page.getByRole('button',{name:'Включить тёмную тему'}).click();
    await page.setViewportSize({width:1440,height:900});
    if (!baseline) {
      // The dark detail view used to inherit a light-theme heading colour.
      const contrast = await page.locator('.dm-list h1').evaluate(el => {
        const luminance = value => value.match(/[\d.]+/g).slice(0,3).map(Number)
          .map(v => v/255).map(v => v <= .04045 ? v/12.92 : ((v+.055)/1.055)**2.4)
          .reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0);
        const fg=luminance(getComputedStyle(el).color);
        const bg=luminance(getComputedStyle(el.closest('.dm-list')).backgroundColor);
        return (Math.max(fg,bg)+.05)/(Math.min(fg,bg)+.05);
      });
      expect(contrast).toBeGreaterThanOrEqual(4.5);
    }
    await shot('dm-desktop-dark-1440');
    for (const width of [320,344,390,430]) { await page.setViewportSize({width,height:844}); await expect(page.locator('.dm-conversation')).toBeVisible(); await shot(`dm-mobile-${width}`); }
    await page.setViewportSize({width:390,height:844});
    if (baseline) return;
    await expect(page.locator('.mobile-nav')).toBeHidden();
    await page.getByRole('button',{name:'Назад к разговорам'}).click();
    await expect(page.locator('.mobile-nav a:visible')).toHaveCount(5);
    await expect(page.locator('.conversation-card').first()).toBeFocused();
    // A was opened once, so its initial HTTP unread count must no longer
    // survive. A live incoming frame for B moves B into the active filter.
    await page.getByRole('button',{name:'Непрочитанные'}).click();
    await expect(page.locator('.conversation-card')).toHaveCount(0);
    await page.evaluate(async peer => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      const own = store.getters.getUser.uid;
      const revision = store.getters['messenger/getUnreadRevision'];
      await store.dispatch('messenger/handleMessengerMessage', {
        type:'private_message', uid:'00000000-0000-4000-8000-000000001231', frontId:'ux-live-unread', sender_uid:peer,
        receiver_uid:own, content:'Новое сообщение', content_type:'text',
        notification:{notify_in_app:false,play_sound:false}, created_at:new Date().toISOString(),
      });
      await store.dispatch('messenger/handleMessengerMessage', {
        type:'private_message', uid:'00000000-0000-4000-8000-000000001232', frontId:'ux-own-echo', sender_uid:own,
        receiver_uid:peer, content:'Моё сообщение', content_type:'text',
        notification:{notify_in_app:false,play_sound:false}, created_at:new Date().toISOString(),
      });
      // A delayed list response must not overwrite a newer realtime count.
      store.commit('messenger/HYDRATE_UNREAD_COUNTS',{rows:[{partner_id:peer,unread_count:0}],revision});
    },peers[1]);
    await expect(page.locator('.conversation-card')).toHaveCount(1);
    await expect(page.locator('.conversation-card')).toHaveAttribute('data-peer',peers[1]);
    await expect(page.locator('.unread-badge')).toHaveText('1');
    for (const width of [320,344,390,430]) {
      await page.setViewportSize({width,height:844});
      const nav=page.getByRole('navigation',{name:'Мобильная навигация'});
      for (const name of ['Пространства','Люди','Чаты','Активность','Профиль']) {
        const link=nav.getByRole('link',{name,exact:true});
        await expect(link).toBeVisible();
        const label=await link.locator('span:visible').evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,height:el.getBoundingClientRect().height,line:Number.parseFloat(getComputedStyle(el).lineHeight)}));
        expect(label.scroll).toBeLessThanOrEqual(label.width+1);
        expect(label.height).toBeLessThanOrEqual(label.line+1);
      }
      await shot(`dm-list-${width}`);
    }
    await page.setViewportSize({width:390,height:844});
    await page.locator('.conversation-card').first().click();
    await page.getByRole('button',{name:'Назад к разговорам'}).click();
    await expect(page.locator('.conversation-card')).toHaveCount(0);
    await page.getByRole('button',{name:'Все',exact:true}).click();
    await page.locator('.conversation-card').first().click();
    await expect(input).toHaveValue('Не отправленный текст А');
    // Real DM composer/view on a synthetic failed transport, with the same
    // existing store mutations used by dispatch and WebSocket delivery.
    await page.evaluate(() => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      const dispatch = store.dispatch;
      window.__uxDmFrames = [];
      store.dispatch = (type, data) => {
        if (type === 'messenger/sendPrivateMessage') {
          window.__uxDmFrames.push(data.frontId);
          const row = { ...data, uid:null, sender_uid:data.sender.uid, isCurrentUser:true, outgoing:data,status:'error' };
          store.commit('messenger/ADD_MESSAGE',{userId:data.receiver_uid,message:row});
          return Promise.resolve({encrypted:false});
        }
        if (type === 'messenger/retryPrivateMessage') {
          window.__uxDmFrames.push(data.frontId);
          const row = store.getters['messenger/getConversation'](data.peerUid).find(item=>item.frontId===data.frontId);
          store.commit('messenger/ADD_MESSAGE',{userId:data.peerUid,message:{...row,uid:'00000000-0000-4000-8000-000000001233',status:'sent'}});
          return Promise.resolve();
        }
        return dispatch(type,data);
      };
    });
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(page.locator('.composer [role=alert]')).toBeVisible();
    await expect(input).toHaveValue('Не отправленный текст А');
    await shot('dm-r01-failed-mobile');
    await page.getByRole('button',{name:'Повторить отправку',exact:true}).click();
    await expect(input).toHaveValue('');
    const dmIds = await page.evaluate(()=>window.__uxDmFrames);
    expect(dmIds).toHaveLength(2);
    expect(dmIds[0]).toBe(dmIds[1]);
    for (const [width,height] of [[320,540],[390,540],[430,844],[1440,900]]) {
      await page.setViewportSize({width,height});
      await assertComposerRow(page,width,height,4);
      await shot('dm-r01-controls-'+width);
    }
    await page.setViewportSize({width:390,height:844});
    await page.getByRole('button',{name:'Назад к разговорам'}).click();
    await expect(page.getByRole('button',{name:'Все',exact:true})).toHaveAttribute('aria-pressed','true');
  } finally { releaseMode(); await context.close(); }
});


test('R01 real Space composer retains a failed attachment and quote and reuses the same client identity', async ({ browser }, testInfo) => {
  test.skip(process.env.PUBCHAT_UX_BASELINE === '1' || testInfo.project.name !== 'chromium', 'R01 application regression on Chromium');
  test.setTimeout(120000);
  const context = await browser.newContext({ baseURL:process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173', viewport:{width:1440,height:900} });
  const page = await context.newPage();
  try {
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('R01 synthetic');
    await page.getByLabel('Уникальный адрес').fill('r01ux' + Date.now().toString(36));
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button',{name:'Создать пространство'}).first().click();
    await page.getByLabel('Название').fill('R01 отправка — тест');
    await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
    await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
    await page.setViewportSize({width:390,height:844});
    const input = page.getByPlaceholder('Сообщение',{exact:true});
    await expect(input).toBeEnabled();
    // A real committed quote from the same synthetic Space.
    await input.fill('Цитата R01');
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(input).toHaveValue('');
    const quoted = page.locator('.message').filter({hasText:'Цитата R01'}).last();
    await expect(quoted).toBeVisible();
    await quoted.getByRole('button',{name:/Ответить на сообщение/}).click();
    await expect(page.locator('.composer__reply')).toContainText('Цитата R01');
    await input.fill('Вложение R01');
    await page.locator('.composer input[type=file]').setInputFiles({
      name:'r01.png',mimeType:'image/png',
      buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jpfQAAAAASUVORK5CYII=','base64'),
    });
    await expect(page.locator('.composer-file')).toHaveCount(1);
    // The first wire submission receives an explicit synthetic error. Hold
    // the same frame on retry so the later edit occurs before the real ACK.
    await page.evaluate(() => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      const socket = store.state.chat.socket;
      const send = socket.send.bind(socket);
      window.__uxR01 = { frames:[], release:null };
      socket.send = raw => {
        let frame; try { frame = JSON.parse(raw); } catch { return send(raw); }
        if (frame.content !== 'Вложение R01') return send(raw);
        window.__uxR01.frames.push(frame);
        if (window.__uxR01.frames.length === 1) {
          queueMicrotask(() => store.dispatch('chat/handleSocketMessage',{type:'error',frontId:frame.frontId}));
        } else {
          window.__uxR01.release = () => send(raw);
        }
      };
    });
    for (const width of [320,390,430]) {
      await page.setViewportSize({width,height:540});
      await assertComposerRow(page,width,540,3);
    }
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    await expect(page.locator('.composer [role=alert]')).toContainText('Черновик сохранён');
    await expect(input).toHaveValue('Вложение R01');
    await expect(page.locator('.composer-file')).toHaveCount(1);
    await expect(page.locator('.composer__reply')).toContainText('Цитата R01');
    await expect(page.getByRole('button',{name:'Удалить файл'})).toBeDisabled();
    await expect(page.getByRole('button',{name:'Отменить ответ'})).toBeDisabled();
    await page.screenshot({path:testInfo.outputPath('after-r01-space-failed.png')});
    await page.getByRole('button',{name:'Повторить отправку',exact:true}).click();
    await expect.poll(()=>page.evaluate(()=>window.__uxR01.frames.length)).toBe(2);
    await input.fill('Новая правка R01');
    const ids = await page.evaluate(() => window.__uxR01.frames.map(frame => frame.frontId));
    expect(ids[0]).toBe(ids[1]);
    expect(await page.evaluate(() => JSON.stringify(window.__uxR01.frames[0]) === JSON.stringify(window.__uxR01.frames[1]))).toBe(true);
    await page.evaluate(()=>window.__uxR01.release());
    await expect(page.locator('.composer__delivery')).toHaveCount(0);
    await expect(input).toHaveValue('Новая правка R01');
    await expect(page.locator('.composer-file')).toHaveCount(0);
    await expect(page.locator('.composer__reply')).toHaveCount(0);
    await expect(page.locator('.message .media-caption').filter({hasText:'Вложение R01'})).toHaveCount(1);
    await input.fill('');
    // Empty layout has one additional video button. The actual Vue component
    // has a single row of four 44 x 44 buttons plus the input.
    for (const [width,height] of [[320,540],[390,540],[430,760],[1440,900]]) {
      await page.setViewportSize({width,height});
      await assertComposerRow(page,width,height,4);
      await page.screenshot({path:testInfo.outputPath('after-r01-space-controls-'+width+'.png')});
    }
  } finally { await context.close(); }
});
