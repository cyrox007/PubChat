import { expect, test, devices, request } from '@playwright/test';
import { randomUUID } from 'node:crypto';
const password='BrowserGate-2026!';
test('Device sessions: real current and remote controls, privacy and responsive layout',async({browser},testInfo)=>{
  test.setTimeout(120000);
  const baseline=process.env.PUBCHAT_DEVICES_BASELINE==='1';
  const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
  expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
  const handle='qadevice'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const device=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
  const context=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage();const peers=[];
  const shot=async name=>{await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-devices-${name}.png`)});};
  const seedSession=async userAgent=>{
    const api=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID(),'User-Agent':userAgent}});
    peers.push(api);
    const csrf=(await (await api.get('/api/csrf/get')).json()).csrf_token;
    const login=await api.post('/api/identity/v2/login',{headers:{'X-CSRF-Token':csrf},data:{identifier:handle,password}});
    expect(login.ok(),await login.text()).toBe(true);
    const data=await login.json(), headers={'X-CSRF-Token':csrf,Authorization:`Bearer ${data.access_token}`};
    const list=await api.get('/api/identity/v2/sessions',{headers});expect(list.ok()).toBe(true);
    return {api,headers,session:(await list.json()).current_session_uid};
  };
  const openDevices=async()=>{await page.locator('.persona-trigger').click();await page.getByRole('menuitem',{name:'Устройства и сеансы'}).click();await expect(page).toHaveURL(/\/settings\/devices/);};
  try {
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Проверка устройств');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    const peer1=await seedSession('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36');
    const peer2=await seedSession('Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0');
    const stranger=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID(),'User-Agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5) AppleWebKit/605.1.15 Version/17.1 Safari/605.1.15'}});
    peers.push(stranger);
    const csrf=(await (await stranger.get('/api/csrf/get')).json()).csrf_token;
    const strangerLogin=await stranger.post('/api/identity/v2/register',{headers:{'X-CSRF-Token':csrf},data:{handle:handle+'other',display_name:'Независимый аккаунт',password}});
    expect(strangerLogin.status(),await strangerLogin.text()).toBe(201);
    const strangerHeaders={'X-CSRF-Token':csrf,Authorization:`Bearer ${(await strangerLogin.json()).access_token}`};
    const foreign=await stranger.delete('/api/identity/v2/sessions/'+peer1.session,{headers:strangerHeaders});
    expect(foreign.status()).toBe(404);
    expect((await peer1.api.get('/api/identity/v2/me',{headers:peer1.headers})).ok()).toBe(true);
    await openDevices();
    await expect(page.locator('.device-card')).toHaveCount(3);
    for(const theme of ['light','dark']){
      if(theme==='dark')await page.getByRole('button',{name:'Включить тёмную тему'}).click();
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
        await page.setViewportSize({width,height:844});await page.evaluate(()=>window.scrollTo(0,0));
        const measure=()=>page.locator('.device-settings').evaluate(el=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,first:Math.round(el.querySelector('.device-card').getBoundingClientRect().top),firstBottom:Math.round(el.querySelector('.device-card').getBoundingClientRect().bottom),currentFirst:el.querySelector('.device-card').classList.contains('device-card--current'),currentTop:Math.round(el.querySelector('.device-card--current').getBoundingClientRect().top),surface:getComputedStyle(el.querySelector('.device-card')).backgroundColor,targets:[...el.querySelectorAll('button,a')].filter(b=>b.getClientRects().length).map(b=>({w:b.getBoundingClientRect().width,h:b.getBoundingClientRect().height}))}));
        if(!baseline){
          // Route transition may briefly leave the previous frame mounted;
          // verify the actual target route is the sole settled frame.
          await expect(page.locator('.app-content > .route-view-frame')).toHaveCount(1);
          await expect(page.locator('.route-view-frame .device-settings')).toBeVisible();
          await expect(page.locator('.ui-route-enter-active,.ui-route-leave-active')).toHaveCount(0);
          await expect(page.locator('.app-content')).toHaveAttribute('aria-busy','false');
          // Independently settle media queries and actual geometry over three
          // consecutive paint samples. No pass threshold participates in this
          // readiness signal; the strict assertions below run once afterward.
          await expect.poll(async()=>page.evaluate(async target=>{
            if(document.fonts.status!=='loaded')return false;
            if(innerWidth!==target || matchMedia('(max-width:680px)').matches!==(target<=680))return false;
            const sample=()=>{const root=document.querySelector('.device-settings'),card=root?.querySelector('.device-card');if(!root||!card)return '';
              const a=root.getBoundingClientRect(),b=card.getBoundingClientRect();
              return JSON.stringify([innerWidth,document.documentElement.clientWidth,document.documentElement.scrollWidth,Math.round(a.x),Math.round(a.width),Math.round(b.y),Math.round(b.width),getComputedStyle(card).backgroundColor]);};
            const samples=[];
            for(let i=0;i<3;i++){await new Promise(r=>requestAnimationFrame(r));samples.push(sample());}
            return Boolean(samples[0])&&samples.every(s=>s===samples[0]);
          },width),{timeout:6000,message:`Actual viewport/route settled ${theme} ${width}`}).toBe(true);
        }
        const m=await measure();console.log('DEVICES_LAYOUT',theme,JSON.stringify(m));
        if(!baseline){expect(m.scrollWidth).toBeLessThanOrEqual(width+1);expect(m.currentFirst).toBe(true);expect(m.first).toBeLessThan(370);expect(m.surface).toBe(theme==='dark'?'rgb(25, 31, 53)':'rgb(255, 255, 255)');expect(m.targets.every(b=>b.w>=44&&b.h>=44)).toBe(true);}
        await shot(`${theme}-${width}`);
      }
    }
    if(baseline)return;
    await page.setViewportSize({width:390,height:844});
    const listPattern='**/api/identity/v2/sessions';
    const refresh=page.locator('.device-settings__header').getByRole('button',{name:'Обновить',exact:true});
    // Real response held out of order: initial skeleton on return, no old
    // private list, then retryable refresh preserves only same-account rows.
    await page.getByRole('link',{name:'‹ Профиль'}).click();
    await expect(page).toHaveURL(/\/profile\//);
    let releaseList, listReady=false;
    await page.route(listPattern,async route=>{
      if(route.request().method()!=='GET')return route.continue();
      const response=await route.fetch();listReady=true;await new Promise(r=>releaseList=r);await route.fulfill({response});
    });
    await openDevices();
    await expect.poll(()=>listReady).toBe(true);
    await expect(page.getByRole('status',{name:'Загружаем активные сеансы'})).toBeVisible();
    await expect(page.locator('.device-card')).toHaveCount(0);
    releaseList();await expect(page.locator('.device-card')).toHaveCount(3);
    await page.unroute(listPattern);
    await page.route(listPattern,route=>route.fulfill({status:503,contentType:'application/json',body:'{}'}));
    await refresh.click();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.locator('.device-card')).toHaveCount(3);
    await expect(page.getByText('Показан последний загруженный список.',{exact:false})).toBeVisible();
    await expect(page.locator('.device-card button').first()).toBeDisabled();
    await page.unroute(listPattern);
    await page.getByRole('button',{name:'Повторить'}).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('.device-card button').first()).toBeEnabled();
    // Terminal denial must erase IP/session rows instead of leaving stale data.
    await page.route(listPattern,route=>route.fulfill({status:403,contentType:'application/json',body:'{}'}));
    await refresh.click();
    await expect(page.getByText('Нет доступа к списку сеансов.')).toBeVisible();
    await expect(page.locator('.device-card')).toHaveCount(0);
    await expect(page.locator('.device-summary')).toHaveCount(0);
    await page.unroute(listPattern);
    await page.getByRole('link',{name:'‹ Профиль'}).click();await openDevices();
    await expect(page.locator('.device-card')).toHaveCount(3);
    const other=page.locator('.device-card:not(.device-card--current)');
    const firefox=other.filter({hasText:'Firefox'});
    const chrome=other.filter({hasText:'Chrome'});
    await expect(firefox).toHaveCount(1);await expect(chrome).toHaveCount(1);
    const single=chrome.getByRole('button',{name:'Завершить',exact:true});
    let mutationCount=0;
    page.on('request',r=>{if(r.method()==='DELETE'&&r.url().includes('/identity/v2/sessions/'))mutationCount++;});
    page.once('dialog',dialog=>dialog.dismiss());await single.click();
    expect(mutationCount).toBe(0);await expect(other).toHaveCount(2);
    // Hold the real DELETE until global action busy guard is observable.
    let releaseDelete, deleteReady=false;
    await page.route('**/api/identity/v2/sessions/'+peer1.session,async route=>{
      deleteReady=true;await new Promise(r=>releaseDelete=r);await route.continue();
    });
    page.once('dialog',dialog=>dialog.accept());await single.click();
    await expect.poll(()=>deleteReady).toBe(true);
    await expect(firefox.getByRole('button',{name:'Завершить все сеансы'})).toBeDisabled();
    await expect(refresh).toBeDisabled();
    releaseDelete();await expect(other).toHaveCount(1);
    await expect(page.getByText('Сеанс завершён.',{exact:true})).toBeVisible();
    expect(mutationCount).toBe(1);
    expect((await peer1.api.get('/api/identity/v2/me',{headers:peer1.headers})).status()).toBe(401);
    await page.unroute('**/api/identity/v2/sessions/'+peer1.session);
    page.once('dialog',dialog=>dialog.accept());await firefox.getByRole('button',{name:'Завершить все сеансы'}).click();
    await expect(other).toHaveCount(0);await expect(page.getByText('Сеансы устройства завершены.')).toBeVisible();
    expect((await peer2.api.get('/api/identity/v2/me',{headers:peer2.headers})).status()).toBe(401);
    const peer3=await seedSession('Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0');
    const peer4=await seedSession('Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36');
    await refresh.click();await expect(other).toHaveCount(2);
    const bulk=page.getByRole('button',{name:'Завершить остальные сеансы'});
    page.once('dialog',dialog=>dialog.accept());await bulk.click();
    await expect(page.getByText('Остальные сеансы завершены.')).toBeVisible();
    await expect(other).toHaveCount(0);
    for(const p of [peer3,peer4])expect((await p.api.get('/api/identity/v2/me',{headers:p.headers})).status()).toBe(401);
    await expect(bulk).toBeDisabled();
    await expect(page.locator('.device-card--current')).toHaveCount(1);
    // Current session logout is also explicit confirmation and actual endpoint.
    page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'Выйти здесь'}).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('.device-card')).toHaveCount(0);
    // Reenter the same screen with another real Account; no previous rows
    // from the old account, even if the browser Device ID is reused.
    await page.getByLabel('Логин или email').fill(handle+'other');
    await page.getByPlaceholder('Ваш пароль').fill(password);
    await page.getByRole('button',{name:'Войти',exact:true}).click();
    await expect(page).toHaveURL(/\/$/);
    await openDevices();
    await expect(page.locator('.device-card')).toHaveCount(2);
    await expect(page.locator('.device-card--current')).toHaveCount(1);
    await expect(page.locator('.device-card:not(.device-card--current)').filter({hasText:'Safari'})).toHaveCount(1);
    await expect(page.locator('.device-card:not(.device-card--current)').filter({hasText:'Firefox'})).toHaveCount(0);
    expect((await stranger.get('/api/identity/v2/me',{headers:strangerHeaders})).ok()).toBe(true);
  }finally{for(const peer of peers)await peer.dispose();await context.close();}
});

// Read only synthetic token claims for equality assertions; never log tokens.
const sessionIdentity = authorization => {
  const claims=JSON.parse(Buffer.from(authorization.split('.')[1],'base64url').toString('utf8'));
  return {account:claims.sub,session:claims.sid};
};
const revokeOthersPath='/api/identity/v2/sessions/revoke-others';
for(const mode of ['different-account','same-account-new-session','same-session','refresh-in-flight']){
  test(`Session mutation retry remains bound to originating login (${mode})`,async({browser},testInfo)=>{
    test.setTimeout(120000);
    const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
    expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
    const handle='qaretry'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
    const device=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
    const context=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
    const page=await context.newPage(),peers=[],mutations=[];
    let release, releaseRefresh, rejected=false, oldResponseReleased=false, refreshHeld=false, refreshReleased=false, refreshCount=0;
    const open=async()=>{await page.locator('.persona-trigger').click();await page.getByRole('menuitem',{name:'Устройства и сеансы'}).click();await expect(page).toHaveURL(/\/settings\/devices/);};
    const login=async identifier=>{await page.getByLabel('Логин или email').fill(identifier);await page.getByPlaceholder('Ваш пароль').fill(password);await page.getByRole('button',{name:'Войти',exact:true}).click();await expect(page).toHaveURL(/\/$/);};
    const apiAccount=async(identifier,register=false)=>{
      const api=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID(),'User-Agent':'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0'}});peers.push(api);
      const csrf=(await (await api.get('/api/csrf/get')).json()).csrf_token;
      const response=await api.post('/api/identity/v2/'+(register?'register':'login'),{headers:{'X-CSRF-Token':csrf},data:register?{handle:identifier,display_name:'Синтетический B',password}:{identifier,password}});
      expect(response.status()).toBe(register?201:200);const body=await response.json();return {api,headers:{'X-CSRF-Token':csrf,Authorization:`Bearer ${body.access_token}`}};
    };
    const sessions=async peer=>{const response=await peer.api.get('/api/identity/v2/sessions',{headers:peer.headers});expect(response.status()).toBe(200);const body=await response.json();return body.devices.flatMap(d=>d.sessions).map(s=>s.uid).sort();};
    const live=peer=>peer.api.get('/api/identity/v2/me',{headers:peer.headers});
    const logout=async()=>{await page.locator('.persona-trigger').click();await page.getByRole('menuitem',{name:'Выйти',exact:true}).click();await expect(page).toHaveURL(/\/login/);};
    const rows=page.locator('.device-card');
    try{
      await page.goto('/registration');await page.getByLabel('Как вас называть?').fill('Синтетический A');await page.getByLabel('Уникальный адрес').fill(handle);await page.getByRole('button',{name:'Продолжить'}).click();await page.getByLabel('Пароль',{exact:true}).fill(password);await page.getByLabel('Повторите пароль').fill(password);await page.getByRole('button',{name:'Войти в PubChat'}).click();await expect(page).toHaveURL(/\/$/);
      const originalPeer=await apiAccount(handle), different=mode==='different-account'||mode==='refresh-in-flight';
      const destinationPeer=different?await apiAccount(handle+'b',true):originalPeer;
      await open();await expect(rows).toHaveCount(2);
      const revokePattern=`**${revokeOthersPath}`;
      page.on('request',req=>{
        if(req.method()==='POST'&&req.url().endsWith('/identity/v2/refresh'))refreshCount++;
        if(req.method()==='POST'&&req.url().endsWith(revokeOthersPath))mutations.push(sessionIdentity(req.headers().authorization));
      });
      await page.route(revokePattern,async route=>{
        if(rejected)return route.continue();
        if(mode==='different-account'||mode==='same-account-new-session'){
          // Send the synthetic rejected credential at the actual backend
          // boundary, representing an expired access token. Do not revoke the
          // whole browser session here: its automatic WS logout would race the
          // explicit account switch that this test must control.
          const response=await route.fetch({headers:{...route.request().headers(),authorization:'Bearer synthetic-invalid-test-token'}});expect(response.status()).toBe(401);rejected=true;
          await new Promise(r=>release=r);await route.fulfill({response});oldResponseReleased=true;
        }else{
          // A real rejected transport attempt, without revoking the source
          // refresh session. The real refresh can issue a token for the same sid.
          const response=await route.fetch({headers:{...route.request().headers(),authorization:'Bearer synthetic-invalid-test-token'}});expect(response.status()).toBe(401);rejected=true;await route.fulfill({response});oldResponseReleased=true;
        }
      });
      if(mode==='refresh-in-flight')await page.route('**/api/identity/v2/refresh',async route=>{
        if(refreshHeld)return route.continue();
        const response=await route.fetch();expect(response.status()).toBe(200);refreshHeld=true;
        await new Promise(r=>releaseRefresh=r);
        // Browser cancellation on auth change is expected. Some engines still
        // accept fulfill after abort; the guard must prevent replay either way.
        try{await route.fulfill({response});}catch{}finally{refreshReleased=true;}
      });
      page.once('dialog',dialog=>dialog.accept());await page.getByRole('button',{name:'Завершить остальные сеансы'}).click();
      await expect.poll(()=>rejected).toBe(true);
      if(mode==='same-session'){
        await expect(page.getByText('Остальные сеансы завершены.')).toBeVisible();await expect(rows).toHaveCount(1);
        expect(mutations.length).toBe(2);expect(mutations[1]).toEqual(mutations[0]);expect(refreshCount).toBe(1);
        expect((await live(originalPeer)).status()).toBe(401);
        console.log('DEVICE_RETRY_SAME_SESSION_OK');return;
      }
      if(mode==='refresh-in-flight')await expect.poll(()=>refreshHeld).toBe(true);
      await logout();await login(different?handle+'b':handle);await open();await expect(rows).toHaveCount(2);
      const expected=await sessions(destinationPeer);expect(expected.length).toBe(2);
      const refreshBeforeRelease=refreshCount;
      if(mode==='refresh-in-flight'){releaseRefresh();releaseRefresh=null;await expect.poll(()=>refreshReleased).toBe(true);}
      else{release();release=null;await expect.poll(()=>oldResponseReleased).toBe(true);}
      // Allow the response interceptor and any network retry to run. This
      // bounded negative observation is backed by the real destination session list.
      await page.waitForTimeout(1000);
      const destinationStatus=(await live(destinationPeer)).status();
      console.log('DEVICE_RETRY_CONTEXT',JSON.stringify({mode,attempts:mutations.length,refreshDelta:refreshCount-refreshBeforeRelease,destinationStatus}));
      expect(mutations.length).toBe(1);expect(refreshCount).toBe(refreshBeforeRelease);expect(destinationStatus).toBe(200);
      expect(await sessions(destinationPeer)).toEqual(expected);await expect(rows).toHaveCount(2);
      // Exercise actual browser refresh with the destination cookie after the
      // stale response. A late origin refresh must not expire or replace it.
      await page.reload();await expect(rows).toHaveCount(2);expect(await sessions(destinationPeer)).toEqual(expected);
    }finally{if(release)release();if(releaseRefresh)releaseRefresh();for(const peer of peers)await peer.dispose();await context.close();}
  });
}
