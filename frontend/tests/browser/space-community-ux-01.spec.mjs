import { expect, test, devices } from '@playwright/test';
const password='BrowserGate-2026!';
test('Real Space community reader-first rules/events/history and existing roles',async({browser},testInfo)=>{
  test.setTimeout(150000);
  const baseline=process.env.PUBCHAT_COMMUNITY_BASELINE==='1';
  const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
  expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
  const handle='qacommunity'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const device=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
  const context=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage(),peers=[];
  page.setDefaultTimeout(15_000);
  const register=async(p,login,name)=>{
    await p.goto('/registration');
    await p.getByLabel('Как вас называть?').fill(name);
    await p.getByLabel('Уникальный адрес').fill(login);
    await p.getByRole('button',{name:'Продолжить'}).click();
    await p.getByLabel('Пароль',{exact:true}).fill(password);
    await p.getByLabel('Повторите пароль').fill(password);
    await p.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(p).toHaveURL(/\/$/);
  };
  const shot=async name=>{await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-community-${name}.png`)});};
  const root=page.locator('.community-shell');
  try {
    await register(page,handle,'Хозяин пространства — тест');
    await page.getByRole('button',{name:'Создать пространство'}).first().click();
    await page.getByLabel('Название').fill('Вечерние разговоры — тест');
    await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
    await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
    const uid=new URL(page.url()).pathname.split('/').pop();
    await expect(page.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
    await expect(page.locator('.connection-chip')).toHaveText('В эфире');
    const info=page.getByRole('button',{name:'Открыть информацию о пространстве'});
    await expect(info).toHaveAttribute('aria-expanded','false');await info.click();
    await expect(info).toHaveAttribute('aria-expanded','true');
    await page.getByRole('navigation',{name:'Навигация пространства'}).getByRole('link',{name:'Центр'}).click();
    await expect(page).toHaveURL(/\/community/);
    await expect(root.getByRole('heading',{name:'Вечерние разговоры — тест'})).toBeVisible();
    await expect(root.getByText('Правила пока не опубликованы')).toBeVisible();
    if(!baseline)await root.locator('.editor-disclosure summary').click();
    await root.getByPlaceholder('Например: Без личных оскорблений').fill('Уважаем собеседников');
    await root.getByPlaceholder('Коротко объясните правило и зачем оно нужно').fill('Не перебиваем и не оскорбляем участников.');
    await root.getByRole('button',{name:'Добавить правило',exact:true}).click();
    await expect(root.getByRole('heading',{name:'Уважаем собеседников'})).toBeVisible();
    for(const theme of ['light','dark']){
      if(theme==='dark')await page.getByRole('button',{name:'Включить тёмную тему'}).click();
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
        await page.setViewportSize({width,height:844});
        await expect(page.locator('.app-content > .route-view-frame')).toHaveCount(1);
        await expect(page.locator('.ui-route-enter-active,.ui-route-leave-active')).toHaveCount(0);
        await page.locator('.space-workspace').evaluate(el=>el.scrollTop=0);
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        if(!baseline)await page.evaluate(async()=>{
          await document.fonts.ready;
          let last='',count=0;
          const until=performance.now()+3000;
          while(performance.now()<until){
            await new Promise(r=>requestAnimationFrame(r));
            const e=document.querySelector('.community-shell'),c=e?.querySelector('.rule-card');
            if(!e||!c)continue;
            const sample=[innerWidth,e.clientWidth,e.getBoundingClientRect().top,c.getBoundingClientRect().top,c.getBoundingClientRect().height].join();
            count=sample===last?count+1:0;last=sample;
            if(count>=3)return;
          }
          throw Error('Community geometry did not settle');
        });
        const m=await root.evaluate(el=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,workspaceScroll:el.closest('.space-workspace').scrollWidth,workspaceWidth:el.closest('.space-workspace').clientWidth,rootTop:Math.round(el.getBoundingClientRect().top),ruleTop:Math.round(el.querySelector('.rule-card').getBoundingClientRect().top),ruleBottom:Math.round(el.querySelector('.rule-card').getBoundingClientRect().bottom),targets:[...el.querySelectorAll('button,a,summary')].filter(b=>b.getClientRects().length).map(b=>({w:b.getBoundingClientRect().width,h:b.getBoundingClientRect().height})),surface:getComputedStyle(el.querySelector('.rule-card')).backgroundColor}));
        console.log('COMMUNITY_LAYOUT',theme,JSON.stringify(m));
        if(!baseline){
          expect(m.width).toBe(width);expect(m.scrollWidth).toBeLessThanOrEqual(width+1);
          expect(m.workspaceScroll).toBeLessThanOrEqual(m.workspaceWidth+1);
          expect(m.ruleTop).toBeLessThanOrEqual(650);expect(m.ruleBottom).toBeLessThanOrEqual(790);
          for(const target of m.targets){expect(target.w).toBeGreaterThanOrEqual(44);expect(target.h).toBeGreaterThanOrEqual(44);}
          await expect(root.locator('.editor-disclosure')).not.toHaveAttribute('open','');
        }
        await shot(`${theme}-${width}`);
      }
    }
    if(baseline)return;
    await page.setViewportSize({width:390,height:844});
    // Inject a bounded single transport failure; subsequent retry uses the real API.
    const path=`/api/spaces/v1/${uid}/rules`;
    let release;
    const pending=new Promise(resolve=>release=resolve);
    await page.route('**'+path,async route=>{
      await pending;
      await route.fulfill({status:503,contentType:'application/json',body:'{}'});
    },{times:1});
    await page.reload({waitUntil:'domcontentloaded'});
    await expect(root.getByRole('status',{name:'Загружаем пространство'})).toBeVisible();
    release();
    await expect(root.getByText('Не удалось загрузить данные пространства.')).toBeVisible();
    await expect(root.getByText('Правила пока не опубликованы')).toHaveCount(0);
    await root.getByRole('button',{name:'Повторить'}).click();
    await expect(root.getByRole('heading',{name:'Уважаем собеседников'})).toBeVisible();

    await root.getByRole('button',{name:'События',exact:true}).click();
    await expect(root.getByText('Событий пока нет')).toBeVisible();
    await root.locator('.editor-disclosure summary').click();
    await root.getByLabel('Название события').fill('Встреча — тест');
    await root.getByLabel('Описание события').fill('Синтетическая встреча');
    await root.getByLabel('Начало').fill('2030-01-02T12:00');
    await root.getByLabel('Окончание').fill('2030-01-02T11:00');
    const eventForm=root.locator('.editor-disclosure form');
    const eventResponse=()=>page.waitForResponse(r=>r.url().endsWith(`/api/spaces/v1/${uid}/events`)&&r.request().method()==='POST');
    let result=eventResponse();
    await eventForm.getByRole('button',{name:'Создать событие'}).click();
    expect((await result).status()).toBe(422);
    await expect(root.getByRole('alert')).toContainText('Окончание должно быть позже начала.');
    await expect(root.getByLabel('Название события')).toHaveValue('Встреча — тест');
    await expect(root.getByLabel('Описание события')).toHaveValue('Синтетическая встреча');
    await root.getByLabel('Окончание').fill('2030-01-02T13:00');
    result=eventResponse();await eventForm.getByRole('button',{name:'Создать событие'}).click();
    const response=await result;expect(response.ok()).toBeTruthy();
    const event=(await response.json()).event;
    await expect(root.getByRole('heading',{name:'Встреча — тест'})).toBeVisible();
    await expect(root.locator('.editor-disclosure')).not.toHaveAttribute('open','');
    await expect(root.getByRole('status')).toContainText('Событие создано.');
    await page.goto(`/spaces/${uid}/community?tab=events&focus=${event.uid}`);
    const card=root.locator(`#event-${event.uid}`);
    await expect(card).toBeFocused();
    await expect(root.getByRole('button',{name:'События',exact:true})).toHaveAttribute('aria-pressed','true');

    // A second real account joins the existing public space as an ordinary member.
    const memberContext=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
    peers.push(memberContext);
    const member=await memberContext.newPage();
    await register(member,handle+'m','Участник — тест');
    const memberRoot=member.locator('.community-shell');
    await member.goto(`/spaces/${uid}/community?tab=events&focus=${event.uid}`);
    await expect(memberRoot.getByRole('heading',{name:'Встреча — тест'})).toBeVisible();
    await expect(memberRoot.getByText('Участник',{exact:true})).toBeVisible();
    await expect(memberRoot.locator('.editor-disclosure,.manager-link,.event-actions')).toHaveCount(0);
    await memberRoot.getByRole('button',{name:'Правила',exact:true}).click();
    await expect(memberRoot.getByRole('heading',{name:'Уважаем собеседников'})).toBeVisible();
    await expect(memberRoot.getByRole('button',{name:'Удалить правило'})).toHaveCount(0);
    await memberRoot.getByRole('button',{name:'История',exact:true}).click();
    await expect(memberRoot.getByText('Создано событие «Встреча — тест»')).toBeVisible();

    await page.bringToFront();
    await expect(card).toBeVisible();
    page.once('dialog',d=>d.dismiss());
    await card.getByRole('button',{name:'Отменить событие'}).click();
    await expect(card.getByRole('button',{name:'Отменить событие'})).toBeVisible();
    const cancelled=page.waitForResponse(r=>r.url().endsWith(`/api/spaces/v1/${uid}/events/${event.uid}`)&&r.request().method()==='PATCH');
    page.once('dialog',d=>d.accept());
    await card.getByRole('button',{name:'Отменить событие'}).click();
    const cancelResponse=await cancelled;expect(cancelResponse.status()).toBe(200);
    expect((await cancelResponse.json()).event.status).toBe('cancelled');
    await expect(card.getByText('Отменено',{exact:true})).toBeVisible();
    await expect(root.getByRole('status')).toContainText('Событие отменено.');
    page.once('dialog',d=>d.accept());
    await card.getByRole('button',{name:'Удалить событие'}).click();
    await expect(card).toHaveCount(0);
    await expect(root.getByRole('status')).toContainText('Событие удалено.');
    await root.getByRole('button',{name:'Правила',exact:true}).click();
    page.once('dialog',d=>d.dismiss());
    await root.getByRole('button',{name:'Удалить правило'}).click();
    await expect(root.getByRole('heading',{name:'Уважаем собеседников'})).toBeVisible();
    page.once('dialog',d=>d.accept());
    await root.getByRole('button',{name:'Удалить правило'}).click();
    await expect(root.getByText('Правила пока не опубликованы')).toBeVisible();
    await expect(root.getByRole('status')).toContainText('Правило удалено.');
    await root.getByRole('button',{name:'История',exact:true}).click();
    await expect(root.getByText('Удалено правило «Уважаем собеседников»')).toBeVisible();
    await root.getByRole('link',{name:'В разговор'}).click();
    await expect(page).toHaveURL(new RegExp('/spaces/'+uid+'$'));
    await expect(page.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();

    // The existing route gate must remain authoritative for a different private space.
    await page.goto('/');
    await page.getByRole('button',{name:'Создать пространство'}).first().click();
    await page.getByLabel('Название').fill('Закрытая встреча — тест');
    await page.getByLabel('Видимость').selectOption('private');
    await page.getByLabel('Как присоединяются').selectOption('invite');
    const created=page.waitForResponse(r=>r.url().endsWith('/api/spaces/v1')&&r.request().method()==='POST');
    await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
    const privateResponse=await created;expect(privateResponse.status()).toBe(201);
    const privateSpace=(await privateResponse.json()).space;
    expect(privateSpace.visibility).toBe('private');
    const privateUid=privateSpace.uid;expect(privateUid).not.toBe(uid);
    await expect(page).toHaveURL(new RegExp('/spaces/'+privateUid+'$'));
    await expect(page.getByPlaceholder('Сообщение',{exact:true})).toBeEnabled();
    await member.bringToFront();
    const denied=member.waitForResponse(r=>r.url().endsWith(`/api/spaces/v1/${privateUid}`)&&r.request().method()==='GET'&&r.status()===403,{timeout:30000});
    await member.goto(`/spaces/${privateUid}/community`);
    expect((await denied).status()).toBe(403);
    await expect(member.locator('.access-gate')).toContainText('Доступ ограничен');
    await expect(memberRoot).toHaveCount(0);
    await expect(member.getByText('Уважаем собеседников',{exact:true})).toHaveCount(0);
  } finally{for(const peer of peers)await peer.close();await context.close();}
});
