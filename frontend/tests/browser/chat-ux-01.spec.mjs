import { expect, test } from '@playwright/test';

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
    await page.getByRole('button',{name:'Непрочитанные'}).click();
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
    await expect(input).toHaveValue('Не отправленный текст А');
    await page.getByRole('button',{name:'Назад к разговорам'}).click();
    await expect(page.getByRole('button',{name:'Непрочитанные'})).toHaveAttribute('aria-pressed','true');
  } finally { releaseMode(); await context.close(); }
});
