import { expect, test, request } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const password='BrowserGate-2026!';
async function seedPeer(base, handle, name, {intent='open',bio='',visibility='public',city='',showLocation=false,availability=null}={}) {
  const api=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID()}});
  try {
    const csrf=await api.get('/api/csrf/get');expect(csrf.ok()).toBe(true);
    const csrfToken=(await csrf.json()).csrf_token;
    const reg=await api.post('/api/identity/v2/register',{headers:{'X-CSRF-Token':csrfToken},data:{handle,display_name:name,password,social_intent:intent,bio}});
    expect(reg.status(),await reg.text()).toBe(201);
    const body=await reg.json();
    const headers={'X-CSRF-Token':csrfToken,Authorization:`Bearer ${body.access_token}`};
    if(city){const res=await api.patch('/api/identity/v2/persona',{headers,data:{city,country:'Россия'}});expect(res.ok(),await res.text()).toBe(true);}
    const privacy=await api.patch('/api/identity/v2/privacy',{headers,data:{profile_visibility:visibility,show_location:showLocation}});expect(privacy.ok(),await privacy.text()).toBe(true);
    if(availability){const res=await api.put('/api/social/v1/availability/me',{headers,data:availability});expect(res.ok(),await res.text()).toBe(true);}
    return {api,headers,uid:body.account.uid,handle,name};
  } catch(error){await api.dispose();throw error;}
}

test('People real discovery, responsive hierarchy and relationship controls',async({browser},testInfo)=>{
  test.setTimeout(120000);
  const baseline=process.env.PUBCHAT_PEOPLE_BASELINE==='1';
  const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
  expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
  const prefix='qapeople'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const peers=[];
  const context=await browser.newContext({baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(15_000);
  let releaseInitial, releaseOld;
  let holdInitial=false, initialReady=false, oldReady=false;
  const discoverPattern=/\/api\/social\/v1\/discover(?:\?|$)/;
  const openPeople=async()=>{await page.locator('a[href="/people"]:visible').first().click();await expect(page).toHaveURL(/\/people(?:\?|$)/);};
  const search=page.getByPlaceholder('Имя, @handle или интересы');
  const doSearch=async q=>{await search.fill(q);const response=page.waitForResponse(r=>r.url().includes('/social/v1/discover')&&new URL(r.url()).searchParams.get('q')===q);await search.press('Enter');await (await response).finished();};
  const card=peer=>page.locator('.person-card').filter({hasText:peer.name});
  const shot=async name=>{await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-people-${name}.png`)});};
  try {
    peers.push(await seedPeer(base,prefix+'a','Анна — тест',{intent:'open',bio:'Люблю книги и спокойные разговоры.',city:'Липецк',showLocation:true}));
    peers.push(await seedPeer(base,prefix+'b','Максим — тест',{intent:'games',bio:'Настольные игры и новые пространства.',city:'Скрытый город',showLocation:false,availability:{intent:'games',duration_minutes:30,note:'Обсудим настольные игры'}}));
    peers.push(await seedPeer(base,prefix+'c','София — тест',{intent:'quiet',bio:'Ищу интересные разговоры без спешки.'}));
    peers.push(await seedPeer(base,prefix+'d','Закрытый образ — тест',{visibility:'private',bio:'Не должно быть в discovery'}));
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('People fixture');
    await page.getByLabel('Уникальный адрес').fill(prefix+'viewer');
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    const viewer=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccount.uid);
    if(!baseline){
      holdInitial=true;
      await page.route(discoverPattern,async route=>{
        if(holdInitial){const response=await route.fetch();initialReady=true;await new Promise(r=>releaseInitial=r);await route.fulfill({response});}
        else await route.continue();
      });
    }
    await openPeople();
    if(!baseline){
      await expect.poll(()=>initialReady).toBe(true);
      await expect(page.locator('.skeleton-grid')).toBeVisible();
      await expect(page.locator('.person-link')).toHaveCount(0);
      await expect(page.getByText('Никого не нашли')).toHaveCount(0);
      await shot('loading-390');
      holdInitial=false;releaseInitial();releaseInitial=undefined;
      await expect(page.locator('.skeleton-grid')).toHaveCount(0);
      await page.unroute(discoverPattern);
    }
    await doSearch(prefix);
    await expect(page.locator('.person-card')).toHaveCount(3);
    await expect(page.getByText('Закрытый образ — тест')).toHaveCount(0);
    await expect(page.getByText('Скрытый город')).toHaveCount(0);
    await expect(page.getByText('Липецк, Россия')).toBeVisible();
    for(const theme of ['light','dark']){
      if(theme==='dark')await page.getByRole('button',{name:'Включить тёмную тему'}).click();
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      const widths=testInfo.project.name==='iphone-webkit'?[320,390,430]:[320,390,1440];
      for(const width of widths){
        await page.setViewportSize({width,height:844});await page.evaluate(()=>window.scrollTo(0,0));
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        const measureLayout=()=>page.locator('.people-shell').evaluate(el=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,searchTop:Math.round(el.querySelector('.search-box').getBoundingClientRect().top),firstCardTop:Math.round(el.querySelector('.person-card').getBoundingClientRect().top),firstCardBottom:Math.round(el.querySelector('.person-card').getBoundingClientRect().bottom),liveTop:Math.round(el.querySelector('.live-intent').getBoundingClientRect().top),surface:getComputedStyle(el.querySelector('.people-hero')).backgroundColor}));
        if(!baseline)await expect.poll(async()=>{
          const m=await measureLayout();return m.width===width && m.scrollWidth<=width+1 && m.searchTop<=220 && m.firstCardTop<=445 && m.firstCardBottom<=730 && m.surface===(theme==='dark'?'rgb(25, 31, 53)':'rgb(255, 255, 255)');
        },{message:`People settled ${theme} ${width}`}).toBe(true);
        const measure=await measureLayout();
        console.log('PEOPLE_LAYOUT',theme,JSON.stringify(measure));
        if(!baseline){
          await expect(page.locator('.live-intent')).toHaveJSProperty('open',false);
          await expect(page.locator('.live-intent .disclosure-content')).toBeHidden();
          await expect(page.locator('.intent-badge')).toHaveCount(2);
          await expect(page.locator('.intent-badge').first()).toBeVisible();
          const boxes=await page.locator('.people-links .ui-button, .search-box button, .live-intent summary, .filter-chip, .person-link, .person-actions button').evaluateAll(els=>els.map(el=>{const r=el.getBoundingClientRect();return {width:r.width,height:r.height}}));
          expect(boxes.every(b=>b.width>=44&&b.height>=44)).toBe(true);
        }
        await shot(`${theme}-${width}`);
      }
    }
    if(baseline){await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'Включить светлую тему'}).click();await page.locator('.person-card').first().scrollIntoViewIfNeeded();await shot('cards-below-fold');return;}
    await page.setViewportSize({width:320,height:844});
    await expect(page.locator('.invite-context')).toHaveCount(0); // viewer has no managed Space
    const summary=page.locator('.live-intent summary');
    await summary.focus();await expect(summary).toBeFocused();await page.keyboard.press('Enter');
    await expect(page.locator('.live-intent')).toHaveJSProperty('open',true);
    await page.getByRole('radio',{name:'Поиграть'}).check();
    await page.getByLabel('О чём хочется поговорить (необязательно)').fill('Тестовый временный статус');
    await page.getByLabel('Срок временного статуса').selectOption('30');
    const [availability]=await Promise.all([page.waitForResponse(r=>r.url().endsWith('/social/v1/availability/me')&&r.request().method()==='PUT'),page.getByRole('button',{name:'Я открыт сейчас'}).click()]);
    expect(availability.ok()).toBe(true);expect((await availability.json()).availability.intent).toBe('games');
    await expect(summary.getByText('Вы ищете игру')).toBeVisible();
    await shot('dark-availability-320');
    await page.getByRole('button',{name:'Завершить',exact:true}).click();
    await expect(summary.getByText('Открыт к общению?')).toBeVisible();
    await summary.focus();await page.keyboard.press('Space');await expect(page.locator('.live-intent')).toHaveJSProperty('open',false);await expect(summary).toBeFocused();

    // Hold a real old-filter response; the newer request must win even after release.
    await page.route(discoverPattern,async route=>{
      const url=new URL(route.request().url());
      if(url.searchParams.get('q')===prefix && url.searchParams.get('social_intent')==='open'){
        const response=await route.fetch();oldReady=true;await new Promise(r=>releaseOld=r);await route.fulfill({response});
      }else await route.continue();
    });
    await page.getByRole('button',{name:'Пообщаться',exact:true}).click();await expect.poll(()=>oldReady).toBe(true);
    await expect(page.locator('.person-link')).toHaveCount(0);
    await page.getByRole('button',{name:'Игры',exact:true}).click();
    await expect(page.getByRole('button',{name:'Игры',exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(page.locator('.person-link')).toHaveCount(1);await expect(card(peers[1])).toBeVisible();
    const oldResponse=page.waitForResponse(r=>new URL(r.url()).searchParams.get('social_intent')==='open'&&r.url().includes('/social/v1/discover'));
    releaseOld();releaseOld=undefined;await (await oldResponse).finished();
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    await expect(page.locator('.person-link')).toHaveCount(1);await expect(card(peers[0])).toHaveCount(0);
    await page.unroute(discoverPattern);
    await page.getByRole('button',{name:'Все',exact:true}).click();await expect(page.locator('.person-link')).toHaveCount(3);
    await page.getByRole('button',{name:'Открыты сейчас',exact:true}).click();await expect(page.locator('.person-link')).toHaveCount(1);await expect(card(peers[1])).toBeVisible();
    await page.getByRole('button',{name:'Открыты сейчас',exact:true}).click();await expect(page.locator('.person-link')).toHaveCount(3);

    // A failed new query must never show the previous result or a false empty state.
    await page.route(discoverPattern,route=>route.fulfill({status:503,json:{detail:'synthetic network unavailable'}}));
    await doSearch(prefix+'missing');await expect(page.getByText('Не удалось загрузить людей',{exact:true})).toBeVisible();
    await expect(page.locator('.person-link')).toHaveCount(0);await expect(page.getByText('Никого не нашли')).toHaveCount(0);
    await shot('dark-error-320');await page.unroute(discoverPattern);
    await page.getByRole('button',{name:'Повторить',exact:true}).click();await expect(page.getByText('Никого не нашли')).toBeVisible();await shot('dark-empty-320');
    await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(3);

    // Pagination uses the submitted filter, not the text being typed for a future search.
    await page.route(discoverPattern,async route=>{const url=new URL(route.request().url());url.searchParams.set('limit','2');const response=await route.fetch({url:url.href});await route.fulfill({response});});
    await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(2);
    await search.fill(prefix+'not-submitted');
    const appendRequest=page.waitForRequest(r=>r.url().includes('/social/v1/discover')&&new URL(r.url()).searchParams.get('offset')==='2');
    await page.getByRole('button',{name:'Показать ещё'}).click();expect(new URL((await appendRequest).url()).searchParams.get('q')).toBe(prefix);
    await expect(page.locator('.person-link')).toHaveCount(3);await page.unroute(discoverPattern);await doSearch(prefix);

    // Actual backend follow and reciprocal friend request (no mocked mutation).
    await card(peers[0]).getByRole('button',{name:'Следить',exact:true}).click();await expect(card(peers[0]).getByRole('button',{name:'Отписаться'})).toBeVisible();
    const relation=await peers[0].api.get(`/api/social/v1/relationships/${viewer}`,{headers:peers[0].headers});expect(relation.ok()).toBe(true);expect((await relation.json()).relationship.followed_by).toBe(true);
    await card(peers[0]).getByRole('button',{name:'Добавить в друзья'}).click();await expect(card(peers[0]).getByText('Запрос отправлен')).toBeVisible();
    await card(peers[0]).getByRole('button',{name:'Отменить запрос'}).click();await expect(card(peers[0]).getByRole('button',{name:'Добавить в друзья'})).toBeVisible();
    const incoming=await peers[0].api.patch(`/api/social/v1/friends/${viewer}`,{headers:peers[0].headers,data:{action:'request'}});expect(incoming.ok()).toBe(true);
    await doSearch(prefix);await expect(card(peers[0]).getByRole('button',{name:'Принять дружбу'})).toBeVisible();
    await card(peers[0]).getByRole('button',{name:'Принять дружбу'}).click();await expect(card(peers[0]).getByText('Вы друзья')).toBeVisible();
    const friend=await peers[0].api.get(`/api/social/v1/relationships/${viewer}`,{headers:peers[0].headers});expect((await friend.json()).relationship.friends).toBe(true);

    // Confirm/cancel are real native dialogs; no automatic block on a stray tap.
    page.once('dialog',d=>d.dismiss());await card(peers[1]).getByRole('button',{name:/Заблокировать пользователя/}).click();await expect(card(peers[1])).toBeVisible();
    page.once('dialog',d=>d.accept());await card(peers[1]).getByRole('button',{name:/Заблокировать пользователя/}).click();await expect(card(peers[1])).toHaveCount(0);
    await expect(search).toBeFocused();
    await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(2);
    const reverse=await peers[1].api.get(`/api/social/v1/discover?q=${prefix}viewer`,{headers:peers[1].headers});expect(reverse.ok()).toBe(true);expect((await reverse.json()).people).toHaveLength(0);

    // Real profile link and Back; existing account relationship is still authoritative.
    await card(peers[0]).locator('.person-link').click();await expect(page).toHaveURL(new RegExp(`/profile/${peers[0].uid}$`));
    await page.goBack();await expect(page).toHaveURL(/\/people$/);await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(2);
    await expect(card(peers[0]).getByText('Вы друзья')).toBeVisible();

    // Create and select an actual secondary Persona through existing profile UI.
    await page.locator('.mobile-nav').getByRole('link',{name:'Профиль'}).click();
    await expect(page.locator('.persona-switcher')).toBeVisible();
    await page.getByPlaceholder('second.persona').fill(prefix+'secondary');await page.getByPlaceholder('Другой образ').fill('Дополнительный тестовый образ');
    await page.locator('.persona-switcher').getByRole('button',{name:'Создать образ'}).click();
    const second=page.locator('.persona-switcher__list li').filter({hasText:'Дополнительный тестовый образ'});
    await second.getByRole('button',{name:'Выбрать'}).click();await expect(second.getByText('Активен')).toBeVisible();
    const current=await page.evaluate(()=>{const s=document.querySelector('#app').__vue_app__.config.globalProperties.$store;return {account:s.getters.getAccount.uid,handle:s.getters.getPersona.handle,role:s.getters.getIdentity.role};});
    expect(current).toEqual({account:viewer,handle:prefix+'secondary',role:'user'});
    await openPeople();await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(2);await expect(card(peers[0]).getByText('Вы друзья')).toBeVisible();
    await expect(card(peers[1])).toHaveCount(0);await expect(page.getByText('Закрытый образ — тест')).toHaveCount(0);

    // A manager's invite action remains scoped to an actual managed Space.
    await page.locator('.mobile-nav a[href="/"]').click();await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button',{name:'Создать пространство'}).first().click();await page.getByLabel('Название').fill('Тест приглашения '+prefix);
    await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
    const spaceUid=new URL(page.url()).pathname.split('/').at(-1);
    await page.goto(`/people?inviteTo=${spaceUid}`);await expect(page.locator('.invite-context')).toBeVisible();
    await page.locator('.invite-context summary').click();await expect(page.getByLabel('Пространство для приглашения')).toHaveValue(spaceUid);
    await page.locator('.invite-context summary').click();await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(2);
    const [invited]=await Promise.all([page.waitForResponse(r=>r.url().includes(`/spaces/v1/${spaceUid}/invitations/${peers[2].uid}`)&&r.request().method()==='POST'),card(peers[2]).getByRole('button',{name:'Пригласить'}).click()]);
    expect(invited.status()).toBe(201);await expect(page.getByText(/Приглашение в .* отправлено/)).toBeVisible();
    const unauthorizedInvite=await peers[2].api.post(`/api/spaces/v1/${spaceUid}/invitations/${peers[0].uid}`,{headers:peers[2].headers});expect(unauthorizedInvite.status()).toBe(403);

    // Terminal denial immediately removes previously visible private projections.
    await page.route(discoverPattern,route=>route.fulfill({status:403,json:{detail:'synthetic access denied'}}));
    await doSearch(prefix);await expect(page.getByText('Поиск недоступен')).toBeVisible();await expect(page.locator('.person-link')).toHaveCount(0);await expect(page.getByText('Никого не нашли')).toHaveCount(0);await page.unroute(discoverPattern);
    await shot('dark-forbidden-320');

    // Actual account change: another ordinary account cannot inherit prior exclusions,
    // a selected manager Space, or private search results from the old identity.
    await page.locator('.persona-trigger').click();await page.getByRole('menuitem',{name:'Выйти'}).click();await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Логин или email').fill(peers[2].handle);await page.getByPlaceholder('Ваш пароль').fill(password);
    await page.getByRole('button',{name:'Войти',exact:true}).click();await expect(page).toHaveURL(/\/$/);
    await openPeople();await doSearch(prefix);await expect(page.locator('.person-link')).toHaveCount(3);
    await expect(card(peers[1])).toBeVisible();await expect(card(peers[3])).toHaveCount(0);await expect(page.locator('.invite-context')).toHaveCount(0);
    const secondAccount=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccount.uid);expect(secondAccount).toBe(peers[2].uid);
  } finally {releaseInitial?.();releaseOld?.();await context.close();await Promise.all(peers.map(p=>p.api.dispose()));}
});
