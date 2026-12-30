import { expect, test, request, devices } from '@playwright/test';
import { randomUUID } from 'node:crypto';
const password='BrowserGate-2026!';
test('Profile Persona responsive editing and privacy',async({browser},testInfo)=>{
  test.setTimeout(120000);
  const baseline=process.env.PUBCHAT_PROFILE_BASELINE==='1';
  const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
  expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
  const prefix='qaprof'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const device=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
  const context=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage();
  const api=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID()}});
  const shot=async name=>{await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-profile-${name}.png`)});};
  try {
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Анна — тестовый образ');
    await page.getByLabel('Уникальный адрес').fill(prefix);
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    await page.locator('a[href^="/profile/"]:visible').first().click();
    await expect(page.locator('.profile-hero')).toBeVisible();
    await expect(page.locator('.persona-switcher__list li')).toHaveCount(1);
    for(const theme of ['light','dark']){
      if(theme==='dark')await page.getByRole('button',{name:'Включить тёмную тему'}).click();
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
        await page.setViewportSize({width,height:844});
        await page.evaluate(()=>window.scrollTo(0,0));
        const measure=()=>page.locator('.profile-page').evaluate(el=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,heroTop:Math.round(el.querySelector('.profile-hero').getBoundingClientRect().top),heroBottom:Math.round(el.querySelector('.profile-hero').getBoundingClientRect().bottom),personaTop:Math.round(el.querySelector('.persona-switcher').getBoundingClientRect().top),personaBottom:Math.round(el.querySelector('.persona-switcher').getBoundingClientRect().bottom),surface:getComputedStyle(el.querySelector('.profile-card')).color}));
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        if(!baseline)await expect.poll(async()=> (await measure()).surface).toBe(theme==='dark'?'rgb(244, 246, 255)':'rgb(17, 25, 54)');
        const layout=await measure();
        console.log('PROFILE_LAYOUT',theme,JSON.stringify(layout));
        if(!baseline){
          expect(layout.scrollWidth).toBeLessThanOrEqual(width+1);
          expect(layout.heroBottom).toBeLessThan(375);
          expect(layout.personaTop).toBeLessThan(400);
          expect(layout.personaBottom).toBeLessThan(790);
          await expect(page.locator('.persona-switcher__create-disclosure')).toHaveJSProperty('open',false);
          const bounds=await page.locator('.profile-actions .ui-button,.persona-switcher .ui-button:visible,.persona-switcher summary').evaluateAll(els=>els.map(e=>({w:e.getBoundingClientRect().width,h:e.getBoundingClientRect().height})));
          expect(bounds.every(b=>b.w>=44&&b.h>=44)).toBe(true);
        }
        await shot(`${theme}-${width}`);
      }
    }
    await page.setViewportSize({width:390,height:844});
    await page.getByRole('button',{name:'Включить светлую тему'}).click();
    await page.getByRole('button',{name:'Настроить образ'}).click();
    await expect(page.locator('.settings-card')).toBeVisible();
    console.log('PROFILE_EDIT_TOP',await page.locator('.settings-card').evaluate(el=>Math.round(el.getBoundingClientRect().top)));
    await shot('edit-390');
    if(baseline)return;
    await expect(page.locator('#profile-edit-title')).toBeFocused();
    await expect(page.locator('.settings-card')).toBeInViewport();
    await expect(page.locator('.persona-switcher')).toHaveCount(0);
    const uid=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccount.uid);
    const primaryUid=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getIdentity.persona.uid);
    const form=page.locator('#profile-edit form');
    await form.getByLabel('Отображаемое имя').fill('L'.repeat(72));
    await form.getByLabel('Город',{exact:true}).fill('Скрытый город');
    await form.getByLabel('О себе').fill('Черновик профиля');
    await form.getByLabel('Кто может начинать личный диалог').selectOption('nobody');
    await expect(form.getByLabel('Показывать город и страну')).not.toBeChecked();
    // Failure does not discard edits; retry via normal UI.
    await page.route('**/api/identity/v2/persona',async route=>route.fulfill({status:503,contentType:'application/json',body:'{}'}));
    await form.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByText('Не удалось сохранить все изменения.',{exact:false})).toBeVisible();
    await expect(form.getByLabel('О себе')).toHaveValue('Черновик профиля');
    await page.unroute('**/api/identity/v2/persona');
    await form.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByText('Изменения сохранены.',{exact:true})).toBeVisible();
    await expect(page.locator('.profile-hero h1')).toHaveText('L'.repeat(72));
    await page.getByRole('button',{name:'Закрыть настройки'}).click();
    await expect(page.getByRole('button',{name:'Настроить образ'})).toBeFocused();
    await page.setViewportSize({width:320,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);
    await page.locator('.persona-switcher summary').focus();await page.keyboard.press('Enter');
    await expect(page.locator('.persona-switcher__create-disclosure')).toHaveJSProperty('open',true);
    const secondary=prefix+'alt';
    await page.getByPlaceholder('second.persona').fill(secondary);
    await page.getByPlaceholder('Другой образ').fill('Дополнительный образ — тест');
    await page.getByRole('button',{name:'Создать образ',exact:true}).click();
    const secondaryRow=page.locator('.persona-switcher__list li').filter({hasText:secondary});
    await expect(secondaryRow).toBeVisible();
    await secondaryRow.getByRole('button',{name:'Выбрать'}).click();
    await expect(page.locator('.profile-hero h1')).toHaveText('Дополнительный образ — тест');
    await page.getByRole('button',{name:'Настроить образ'}).click();
    await expect(page.getByLabel('Кто может начинать личный диалог')).toHaveCount(0);
    await expect(page.getByLabel('Дата рождения',{exact:false})).toHaveCount(0);
    await expect(page.getByText('Дополнительный образ пока приватен.',{exact:false})).toBeVisible();
    const active=await page.evaluate(()=>{const i=document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getIdentity;return {account:i.account.uid,persona:i.persona.uid};});
    expect(active.account).toBe(uid);expect(active.persona).not.toBe(primaryUid);
    await page.getByRole('button',{name:'Закрыть настройки'}).click();
    await page.locator('.persona-switcher__list li').filter({hasText:'@'+prefix+' · Основной'}).getByRole('button',{name:'Выбрать'}).click();
    await expect(page.locator('.profile-hero h1')).toHaveText('L'.repeat(72));
    // Peer API checks real privacy and no admin action leaked for regular account.
    const csrf=await api.get('/api/csrf/get');const token=(await csrf.json()).csrf_token;
    const registration=await api.post('/api/identity/v2/register',{headers:{'X-CSRF-Token':token},data:{handle:prefix+'peer',display_name:'Другой участник',password}});
    expect(registration.status(),await registration.text()).toBe(201);
    const body=await registration.json();
    const headers={'X-CSRF-Token':token,Authorization:`Bearer ${body.access_token}`};
    const peerView=await api.get('/api/identity/v2/profiles/'+uid,{headers});
    expect(peerView.ok()).toBe(true);
    const projection=(await peerView.json()).profile;
    // A delayed successful peer response must never replace own profile after
    // navigating away by the real mobile navigation.
    await page.locator('.mobile-nav a[href="/people"]').click();
    await page.getByPlaceholder('Имя, @handle или интересы').fill(prefix+'peer');
    await page.getByPlaceholder('Имя, @handle или интересы').press('Enter');
    const peerLink=page.locator(`a[href="/profile/${body.account.uid}"]:visible`).first();
    await expect(peerLink).toBeVisible();
    let releasePeer, peerReady=false;
    await page.route('**/api/identity/v2/profiles/'+body.account.uid,async route=>{
      const response=await route.fetch();peerReady=true;
      await new Promise(r=>releasePeer=r);await route.fulfill({response});
    });
    await peerLink.click();await expect.poll(()=>peerReady).toBe(true);
    await expect(page.getByRole('status',{name:'Загружаем профиль'})).toBeVisible();
    await page.locator('.mobile-nav').getByRole('link',{name:'Профиль'}).click();
    await expect(page.locator('.profile-hero h1')).toHaveText('L'.repeat(72));
    const oldResponse=page.waitForResponse(r=>r.url().endsWith('/identity/v2/profiles/'+body.account.uid));
    releasePeer();await (await oldResponse).finished();
    await expect(page.locator('.profile-hero h1')).toHaveText('L'.repeat(72));
    await page.unroute('**/api/identity/v2/profiles/'+body.account.uid);
    expect(projection.contact_policy).toBe('nobody');expect(projection.city||'').toBe('');
    await api.patch('/api/identity/v2/privacy',{headers,data:{profile_visibility:'private'}});
    await page.goto('/profile/'+body.account.uid);
    await expect(page.getByRole('heading',{name:'Профиль недоступен'})).toBeVisible();
    await expect(page.locator('.profile-hero')).toHaveCount(0);
    await expect(page.getByRole('button',{name:'Повторить'})).toHaveCount(0);
    await page.route('**/api/identity/v2/profiles/'+uid,async route=>route.fulfill({status:503,contentType:'application/json',body:'{}'}));
    await page.goto('/profile/'+uid);
    await expect(page.getByRole('button',{name:'Повторить'})).toBeVisible();
    await page.unroute('**/api/identity/v2/profiles/'+uid);
    await page.getByRole('button',{name:'Повторить'}).click();
    await expect(page.locator('.profile-hero h1')).toHaveText('L'.repeat(72));
  } finally {await api.dispose();await context.close();}
});
