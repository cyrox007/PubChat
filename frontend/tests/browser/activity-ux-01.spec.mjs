import { expect, test } from '@playwright/test';

const items = [
  {uid:'00000000-0000-4000-8000-000000000311',kind:'space_reply',title:'Ответ в пространстве',body:'Анна ответила на ваше сообщение.',created_at:'2026-12-29T12:30:00Z',is_read:false},
  {uid:'00000000-0000-4000-8000-000000000312',kind:'activity_reminder',title:'Встреча сообщества',body:'Запланированная встреча скоро начнётся.',created_at:'2026-12-29T11:00:00Z',occurrence_starts_at:'2026-12-29T13:00:00Z',is_read:false},
  {uid:'00000000-0000-4000-8000-000000000313',kind:'friend_birthday',title:'День рождения друга',body:'Сегодня день рождения Дмитрия.',created_at:'2026-12-28T10:00:00Z',is_read:true},
];

test('Activity inbox before settings, responsive accessible states', async ({ browser }, testInfo) => {
  test.setTimeout(120000);
  const baseline=process.env.PUBCHAT_ACTIVITY_BASELINE==='1';
  const c=await browser.newContext({baseURL:process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173',viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await c.newPage();
  let data=structuredClone(items), mode='normal', release, started=false;
  const count=()=>data.filter(i=>!i.is_read).length;
  const prefs={email_unread_dm_nudge:false,friend_birthday_reminders:true,web_push_messenger:false,web_push_space:false,messenger_sound:true,space_sound:true};
  await page.route(/\/api\/notifications\/v1(?:\/|\?|$)/,async route=>{
    const url=new URL(route.request().url()), path=url.pathname, method=route.request().method();
    if(path==='/api/notifications/v1' && method==='GET'){
      if(url.searchParams.get('limit')==='100') {
        if(mode==='hold') {started=true;await new Promise(resolve=>release=resolve);}
        if(mode==='error')return route.fulfill({status:503,json:{detail:'synthetic unavailable'}});
        if(mode==='forbidden')return route.fulfill({status:403,json:{detail:'synthetic access denied'}});
      }
      return route.fulfill({json:{notifications:data,unread:count()}});
    }
    if(path.endsWith('/sync')||path.endsWith('/unread-count'))return route.fulfill({json:{unread:count()}});
    if(path.endsWith('/message-preferences')){
      if(method==='PATCH')Object.assign(prefs,route.request().postDataJSON());
      return route.fulfill({json:{preferences:prefs}});
    }
    if(path.endsWith('/web-push/config'))return route.fulfill({json:{enabled:false}});
    if(path.endsWith('/subscriptions/status'))return route.fulfill({json:{registered_devices:0}});
    if(path.endsWith('/read-all')){data=data.map(x=>({...x,is_read:true}));return route.fulfill({json:{unread:0}})}
    if(path.endsWith('/read')){const uid=path.split('/').at(-2);data=data.map(x=>x.uid===uid?{...x,is_read:true}:x);return route.fulfill({json:{notification:data.find(x=>x.uid===uid)}})}
    return route.continue();
  });
  const screenshot=async(name)=>{await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-${name}.png`)});};
  const open=async()=>{await page.locator('.mobile-nav a[href="/notifications"]:visible,.topbar-actions a[href="/notifications"]:visible').last().click();await expect(page).toHaveURL(/\/notifications$/)};
  try{
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Activity fixture');
    await page.getByLabel('Уникальный адрес').fill('pwactivity'+Date.now().toString(36)+Math.random().toString(36).slice(2,5));
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    if(!baseline){mode='hold';started=false;}
    await open();
    if(!baseline){
      await expect.poll(()=>started).toBe(true);
      await expect(page.locator('.activity-skeleton')).toBeVisible();
      await expect(page.locator('.notification-card')).toHaveCount(0);
      await expect(page.getByText('Уведомлений пока нет')).toHaveCount(0);
      await screenshot('loading-390');
      mode='normal';release();release=undefined;
    }
    await expect(page.locator('.notification-card')).toHaveCount(3);
    await expect(page.locator('.notification-card.unread')).toHaveCount(2);
    for(const theme of ['light','dark']){
      if(theme==='dark')await page.getByRole('button',{name:'Включить тёмную тему'}).click();
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      // A DPR3 iPhone profile tests real handset widths; desktop geometry
      // (1440px) is independently covered by Chromium/Firefox/WebKit desktop.
      const widths=testInfo.project.name==='iphone-webkit'?[320,390,430]:[320,390,1440];
      for(const width of widths){
        await page.setViewportSize({width,height:844});
        await page.evaluate(()=>window.scrollTo(0,0));
        const measureLayout=()=>page.locator('.notification-shell').evaluate(el=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,firstRowTop:Math.round(el.querySelector('.notification-card').getBoundingClientRect().top),firstRowBottom:Math.round(el.querySelector('.notification-card').getBoundingClientRect().bottom),settingsTop:Math.round(el.querySelector('.delivery-card').getBoundingClientRect().top),surface:getComputedStyle(el.querySelector('.activity-header, .notification-hero')).backgroundColor}));
        // Theme/viewport changes are asynchronous on WebKit. Assert the actual
        // final color and bounds in one frame before measuring or taking a shot.
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        if(!baseline){
          let measured;
          await expect.poll(async()=>{
            measured=await measureLayout();
            return measured.width===width && measured.scrollWidth<=width+1 && measured.firstRowTop<=340 && measured.firstRowBottom<550 && measured.surface===(theme==='dark'?'rgb(25, 31, 53)':'rgb(255, 255, 255)');
          },{message:`Activity settled ${theme} ${width}`}).toBe(true);
        }
        const measure=await measureLayout();
        console.log('ACTIVITY_LAYOUT',theme,JSON.stringify(measure));
        if(!baseline){
          expect(measure.scrollWidth).toBeLessThanOrEqual(width+1);
          expect(measure.firstRowTop).toBeLessThanOrEqual(340);
          expect(measure.firstRowBottom).toBeLessThan(550);
          await expect(page.locator('.delivery-card')).toHaveJSProperty('open',false);
          await expect(page.locator('.delivery-content')).toBeHidden();
          const boxes=await page.locator('.activity-actions .ui-button, .delivery-summary, .notification-card').evaluateAll(elements=>elements.map(el=>{const r=el.getBoundingClientRect();return {width:r.width,height:r.height,left:r.left,right:r.right}}));
          expect(boxes.every(b=>b.width>=44&&b.height>=44&&b.left>=0&&b.right<=width+1)).toBe(true);
          await expect(page.locator('.notification-icon svg')).toHaveCount(3);
        }
        await screenshot(`${theme}-${width}`);
      }
    }
    if(baseline){
      await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'Включить светлую тему'}).click();
      await page.locator('.notification-card').first().scrollIntoViewIfNeeded();await screenshot('mobile-inbox-beyond-fold');
      return;
    }
    await page.setViewportSize({width:320,height:844});
    const summary=page.locator('.delivery-summary');
    await summary.focus();await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.delivery-card')).toHaveAttribute('open','');
    const email=page.getByRole('checkbox',{name:/Email, если давно не заходили/});
    await expect(email).toBeEnabled();
    await expect(email).not.toBeChecked();
    // Label is a real hit target, not a small checkbox alone. Existing mutation is preserved.
    const label=page.locator('label.delivery-option').filter({hasText:'Email, если давно не заходили'});
    expect((await label.boundingBox()).height).toBeGreaterThanOrEqual(44);
    await label.getByText('Email, если давно не заходили').click();
    await expect(email).toBeChecked();
    await expect.poll(()=>prefs.email_unread_dm_nudge).toBe(true);
    await expect(page.getByRole('checkbox',{name:/Адресные ответы из Space/})).toBeDisabled();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
    await screenshot('dark-settings-320');
    await summary.focus();await page.keyboard.press('Space');
    await expect(page.locator('.delivery-content')).toBeHidden();
    await expect(summary).toBeFocused();

    const refresh=page.getByRole('button',{name:'Обновить уведомления'});
    mode='hold';started=false;
    await refresh.click();await expect.poll(()=>started).toBe(true);
    await expect(page.locator('.notification-card')).toHaveCount(3);
    await expect(refresh).toBeDisabled();
    await expect(page.locator('.activity-skeleton')).toHaveCount(0);
    await screenshot('refresh-retains-content');
    mode='error';release();release=undefined;
    await expect(page.getByText('Показаны ранее загруженные уведомления.')).toBeVisible();
    await expect(page.locator('.notification-card')).toHaveCount(3);
    await screenshot('error-with-content');
    mode='normal';await page.getByRole('button',{name:'Повторить',exact:true}).click();
    await expect(page.getByText('Показаны ранее загруженные уведомления.')).toHaveCount(0);
    await expect(page.locator('.notification-card')).toHaveCount(3);

    const first=page.locator('.notification-card').first();
    await first.focus();await expect(first).toBeFocused();await page.keyboard.press('Enter');
    await expect(page.locator('.notification-card.unread')).toHaveCount(1);
    await expect(page.getByText('Непрочитанных: 1')).toBeVisible();
    await page.getByRole('button',{name:'Прочитать все'}).click();
    await expect(page.locator('.notification-card.unread')).toHaveCount(0);
    await expect(page.getByRole('button',{name:'Прочитать все'})).toBeDisabled();
    data=[];await refresh.click();
    await expect(page.getByText('Уведомлений пока нет')).toBeVisible();
    await expect(page.getByRole('link',{name:'Найти пространство'})).toBeVisible();
    await screenshot('dark-empty-320');
    data=structuredClone(items);await refresh.click();
    await expect(page.locator('.notification-card')).toHaveCount(3);
    mode='forbidden';await refresh.click();
    await expect(page.getByText('Уведомления недоступны')).toBeVisible();
    await expect(page.locator('.notification-card')).toHaveCount(0);
    await expect(page.locator('.delivery-card')).toHaveCount(0);
    await expect(refresh).toBeDisabled();
    await expect(page.getByText('Уведомлений пока нет')).toHaveCount(0);
    await screenshot('forbidden-320');
  }finally{release?.();await c.close()}
});

test.describe('Activity mutation failures', () => {
  // Match the existing Activity fixture: intercept API calls, not cached service-worker data.
  test.use({serviceWorkers:'block'});
  for (const action of ['single', 'all']) {
    test(`Activity ${action} read denial clears private inbox and prevents navigation`, async ({ page }) => {
      const fixture = structuredClone(items);
      // A real route target, but no real user's content or identity.
      fixture[0].context_space_uid = '00000000-0000-4000-8000-000000000321';
      let denied = 0, transient = action === 'all';
      let holdList = false, releaseList, listHeld = false;
      let holdGlobal = false, releaseGlobal, globalHeld = false;
      await page.route(/\/api\/notifications\/v1(?:\/|\?|$)/, async route => {
        const {pathname: path} = new URL(route.request().url());
        if (path.endsWith('/read') || path.endsWith('/read-all')) {
          expect(path.endsWith(action === 'single' ? '/read' : '/read-all')).toBe(true);
          if (transient) {
            transient = false;
            return route.fulfill({status:503,json:{detail:'synthetic unavailable'}});
          }
          denied++;
          return route.fulfill({status:403,json:{detail:'synthetic access denied'}});
        }
        if (path.endsWith('/sync') || path.endsWith('/unread-count')) return denied
          ? route.fulfill({status:403,json:{detail:'synthetic access denied'}})
          : route.fulfill({json:{unread:2}});
        if (path.endsWith('/message-preferences')) return route.fulfill({json:{preferences:{}}});
        if (path.endsWith('/web-push/config')) return route.fulfill({json:{enabled:false}});
        if (path.endsWith('/subscriptions/status')) return route.fulfill({json:{registered_devices:0}});
        if (path === '/api/notifications/v1') {
          if (holdGlobal && new URL(route.request().url()).searchParams.get('limit') === '50') {
            holdGlobal = false; globalHeld = true;
            await new Promise(resolve => { releaseGlobal = resolve; });
            return route.fulfill({json:{notifications:fixture,unread:2}});
          }
          if (holdList && new URL(route.request().url()).searchParams.get('limit') === '100') {
            holdList = false;
            listHeld = true;
            await new Promise(resolve => { releaseList = resolve; });
            return route.fulfill({json:{notifications:fixture,unread:2}});
          }
          if (denied) return route.fulfill({status:403,json:{detail:'synthetic access denied'}});
          return route.fulfill({json:{notifications:fixture,unread:2}});
        }
        return route.continue();
      });
      await page.goto('/registration');
      await page.getByLabel('Как вас называть?').fill('Activity denial fixture');
      await page.getByLabel('Уникальный адрес').fill('pwdeny'+Date.now().toString(36)+Math.random().toString(36).slice(2,5));
      await page.getByRole('button',{name:'Продолжить'}).click();
      await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
      await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
      await page.getByRole('button',{name:'Войти в PubChat'}).click();
      await expect(page).toHaveURL(/\/$/);
      await page.locator('.mobile-nav a[href="/notifications"]:visible,.topbar-actions a[href="/notifications"]:visible').last().click();
      await expect(page.locator('.notification-card')).toHaveCount(3);
      await expect(page.locator('.notification-link')).toHaveAttribute('aria-label','Напоминания: 2 непрочитанных');
      if (action === 'all') {
        // A temporary mutation failure remains retryable; it must not clear the inbox.
        await page.getByRole('button',{name:'Прочитать все'}).click();
        await expect(page.getByText('Не удалось обновить состояние уведомлений.')).toBeVisible();
        await expect(page.locator('.notification-card')).toHaveCount(3);
        await expect(page.getByRole('button',{name:'Прочитать все'})).toBeEnabled();
      }
      try {
        // Start a real list request before the denied mutation. Its late successful
        // response must not reopen access or repopulate the previously loaded inbox.
        holdList = true;
        await page.evaluate(() => window.dispatchEvent(new Event('pubchat:notifications-changed')));
        await expect.poll(() => listHeld).toBe(true);
        holdGlobal = true;
        await expect.poll(async () => {
          if (!globalHeld) await page.evaluate(() => window.dispatchEvent(new Event('focus')));
          return globalHeld;
        }).toBe(true);
        if (action === 'single') await page.locator('.notification-card').filter({hasText:fixture[0].title}).click();
        else await page.getByRole('button',{name:'Прочитать все'}).click();
        await expect.poll(()=>denied).toBe(1);
        await expect(page.getByText('Уведомления недоступны')).toBeVisible();
        await expect(page.locator('.notification-link')).toHaveAttribute('aria-label','Напоминания');
        const lateResponse = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/notifications/v1' && url.searchParams.get('limit') === '100' && response.status() === 200;
        });
        releaseList(); releaseList = undefined;
        await (await lateResponse).finished();
        const lateGlobal = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.pathname === '/api/notifications/v1' && url.searchParams.get('limit') === '50' && response.status() === 200;
        });
        releaseGlobal(); releaseGlobal = undefined;
        await (await lateGlobal).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await expect(page.getByText('Уведомления недоступны')).toBeVisible();
        await expect(page.locator('.notification-link')).toHaveAttribute('aria-label','Напоминания');
        await expect(page).toHaveURL(/\/notifications$/);
        await expect(page.locator('.notification-card')).toHaveCount(0);
        await expect(page.locator('.delivery-card')).toHaveCount(0);
        await expect(page.getByText('Статус недоступен')).toBeVisible();
        await expect(page.getByRole('button',{name:'Обновить уведомления'})).toBeDisabled();
        await expect(page.getByRole('button',{name:'Прочитать все'})).toBeDisabled();
        await expect(page.getByRole('button',{name:'Повторить',exact:true})).toHaveCount(0);
        await expect(page.getByText('Уведомлений пока нет')).toHaveCount(0);
      } finally { releaseList?.(); releaseGlobal?.(); }
    });
  }
});


test.describe('Activity successful read ordering', () => {
  test.use({serviceWorkers:'block'});
  for (const scenario of ['duplicate', 'late list']) {
    test(`Activity ${scenario} single read resolves once with authoritative unread count`, async ({page}) => {
      let data = structuredClone(items), reads = 0;
      let holdRead = true, releaseRead, readHeld = false;
      let holdList = false, releaseList, listHeld = false;
      const target = data[0]; // No navigation target: keep the actual inbox mounted.
      const count = () => data.filter(x => !x.is_read).length;
      await page.route(/\/api\/notifications\/v1(?:\/|\?|$)/, async route => {
        const url = new URL(route.request().url()), path = url.pathname;
        if (path.endsWith('/read')) {
          reads++;
          if (holdRead) { holdRead = false; readHeld = true; await new Promise(resolve => { releaseRead = resolve; }); }
          data = data.map(x => x.uid === target.uid ? {...x,is_read:true} : x);
          if (scenario === 'duplicate' && reads === 1) {
            // Two new server notices arrive after the initial list, so an arithmetic decrement is not authoritative.
            data.push({...items[0],uid:'00000000-0000-4000-8000-000000000323'}, {...items[1],uid:'00000000-0000-4000-8000-000000000324'});
          }
          return route.fulfill({json:{notification:data.find(x => x.uid === target.uid)}});
        }
        if (path.endsWith('/sync') || path.endsWith('/unread-count')) return route.fulfill({json:{unread:count()}});
        if (path.endsWith('/message-preferences')) return route.fulfill({json:{preferences:{}}});
        if (path.endsWith('/web-push/config')) return route.fulfill({json:{enabled:false}});
        if (path.endsWith('/subscriptions/status')) return route.fulfill({json:{registered_devices:0}});
        if (path === '/api/notifications/v1') {
          const snapshot = {notifications:structuredClone(data),unread:count()};
          if (holdList && url.searchParams.get('limit') === '100') {
            holdList = false; listHeld = true; await new Promise(resolve => { releaseList = resolve; });
          }
          return route.fulfill({json:snapshot});
        }
        return route.continue();
      });
      await page.goto('/registration');
      await page.getByLabel('Как вас называть?').fill('Activity ordering fixture');
      await page.getByLabel('Уникальный адрес').fill('pwread'+Date.now().toString(36)+Math.random().toString(36).slice(2,5));
      await page.getByRole('button',{name:'Продолжить'}).click();
      await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
      await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
      await page.getByRole('button',{name:'Войти в PubChat'}).click();
      await expect(page).toHaveURL(/\/$/);
      await page.locator('.mobile-nav a[href="/notifications"]:visible,.topbar-actions a[href="/notifications"]:visible').last().click();
      await expect(page.locator('.notification-card.unread')).toHaveCount(2);
      const card = page.locator('.notification-card').filter({hasText:target.title});
      try {
        if (scenario === 'late list') {
          holdList = true;
          await page.evaluate(() => window.dispatchEvent(new Event('pubchat:notifications-changed')));
          await expect.poll(() => listHeld).toBe(true);
        }
        await card.click();
        await expect.poll(() => readHeld).toBe(true);
        if (scenario === 'duplicate') {
          await card.evaluate(el => el.click());
          // Wait for a browser round trip so an incorrectly repeated PATCH reaches our fixture.
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        }
        releaseRead(); releaseRead = undefined;
        await expect(card).not.toHaveClass(/unread/);
        if (scenario === 'late list') {
          const late = page.waitForResponse(response => new URL(response.url()).searchParams.get('limit') === '100');
          releaseList(); releaseList = undefined;
          await (await late).finished();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        }
        await expect.poll(() => reads).toBe(1);
        await expect(card).not.toHaveClass(/unread/);
        await expect(page.locator('.notification-card.unread')).toHaveCount(1);
        await expect(page.locator('.notification-link')).toHaveAttribute('aria-label',`Напоминания: ${scenario === 'duplicate' ? 3 : 1} непрочитанных`);
      } finally { releaseRead?.(); releaseList?.(); }
    });
  }
});


test.describe('Activity notification account isolation', () => {
  test.use({serviceWorkers:'block'});
  test('Activity old Account sync and poll cannot overwrite new Account count', async ({page}) => {
    let nextAccount = false, holdSync = false, holdPoll = false, releaseSync, releasePoll, syncHeld = false, pollHeld = false;
    await page.route(/\/api\/notifications\/v1(?:\/|\?|$)/, async route => {
      const url = new URL(route.request().url()), path = url.pathname;
      const snapshot = nextAccount ? {notifications:[],unread:0} : {notifications:items,unread:2};
      if (path.endsWith('/sync')) {
        if (holdSync) { holdSync = false; syncHeld = true; await new Promise(resolve => { releaseSync = resolve; }); }
        return route.fulfill({json:{unread:snapshot.unread}});
      }
      if (path.endsWith('/unread-count')) return route.fulfill({json:{unread:snapshot.unread}});
      if (path.endsWith('/message-preferences')) return route.fulfill({json:{preferences:{}}});
      if (path.endsWith('/web-push/config')) return route.fulfill({json:{enabled:false}});
      if (path.endsWith('/subscriptions/status')) return route.fulfill({json:{registered_devices:0}});
      if (path === '/api/notifications/v1') {
        if (holdPoll && url.searchParams.get('limit') === '50') {
          holdPoll = false; pollHeld = true; await new Promise(resolve => { releasePoll = resolve; });
        }
        return route.fulfill({json:snapshot});
      }
      return route.continue();
    });
    const register = async () => {
      await page.getByLabel('Как вас называть?').fill(nextAccount ? 'New Activity fixture' : 'Old Activity fixture');
      await page.getByLabel('Уникальный адрес').fill('pwact'+Date.now().toString(36)+Math.random().toString(36).slice(2,5));
      await page.getByRole('button',{name:'Продолжить'}).click();
      await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
      await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
      await page.getByRole('button',{name:'Войти в PubChat'}).click();
      await expect(page).toHaveURL(/\/$/);
    };
    const open = async () => {
      await page.locator('.mobile-nav a[href="/notifications"]:visible,.topbar-actions a[href="/notifications"]:visible').last().click();
      await expect(page).toHaveURL(/\/notifications$/);
    };
    try {
      await page.goto('/registration'); await register(); await open();
      await expect(page.locator('.notification-card')).toHaveCount(3);
      await expect(page.locator('.notification-link')).toHaveAttribute('aria-label','Напоминания: 2 непрочитанных');
      holdSync = true;
      await page.getByRole('button',{name:'Обновить уведомления'}).click();
      await expect.poll(() => syncHeld).toBe(true);
      holdPoll = true;
      await expect.poll(async () => {
        if (!pollHeld) await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        return pollHeld;
      }).toBe(true);
      await page.locator('.persona-trigger').click();
      await page.getByRole('menuitem',{name:'Выйти'}).click();
      await expect(page).toHaveURL(/\/login$/);
      nextAccount = true;
      await page.getByRole('link',{name:'Создать образ'}).last().click();
      await register(); await open();
      await expect(page.getByText('Уведомлений пока нет')).toBeVisible();
      await expect(page.locator('.notification-link')).toHaveAttribute('aria-label','Напоминания');
      const lateSync = page.waitForResponse(response => new URL(response.url()).pathname === '/api/notifications/v1/sync');
      const latePoll = page.waitForResponse(response => new URL(response.url()).searchParams.get('limit') === '50');
      releaseSync(); releaseSync = undefined; releasePoll(); releasePoll = undefined;
      await (await lateSync).finished(); await (await latePoll).finished();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect(page.getByText('Уведомлений пока нет')).toBeVisible();
      await expect(page.locator('.notification-link')).toHaveAttribute('aria-label','Напоминания');
      await expect(page.locator('.notification-card')).toHaveCount(0);
    } finally { releaseSync?.(); releasePoll?.(); }
  });
});
