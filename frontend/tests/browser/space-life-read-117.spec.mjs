import { expect, test } from '@playwright/test';

// Deterministic network failures in a non-PWA view, same fixture policy as
// existing browser tests. All successful operations use the real synthetic DB.
test.use({ serviceWorkers: 'block' });

test('SpaceLife distinguishes unavailable reads from confirmed empty activities', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  expect(['127.0.0.1','localhost']).toContain(new URL(testInfo.project.use.baseURL).hostname);
  const handle='pwlife'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  await page.goto('/registration',{waitUntil:'domcontentloaded'});
  await page.getByLabel('Как вас называть?').fill('Жизнь — синтетический тест');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  await page.getByRole('button',{name:'Создать пространство'}).first().click();
  const dialog=page.getByRole('dialog',{name:'Создать пространство'});
  await dialog.getByLabel('Название').fill('Активности '+handle);
  await dialog.getByRole('button',{name:'Создать пространство'}).click();
  await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
  const chatUrl=page.url();
  const uid=new URL(chatUrl).pathname.split('/').pop();
  const activityPath=`/api/activities/v1/spaces/${uid}`;
  const reminderPath=`/api/notifications/v1/spaces/${uid}/reminders`;
  const activityResponse=(method='GET',status=200)=>page.waitForResponse(r=>new URL(r.url()).pathname===activityPath&&r.request().method()===method&&r.status()===status);
  const reminderResponse=(status=200)=>page.waitForResponse(r=>new URL(r.url()).pathname===reminderPath&&r.request().method()==='GET'&&r.status()===status);
  let rejectActivity=false,rejectReminder=false,postAttempts=0;
  let holdNextActivity=false,markHeld,releaseHeld;
  const held=new Promise(resolve=>{markHeld=resolve;});
  const release=new Promise(resolve=>{releaseHeld=resolve;});
  await page.route(`**${activityPath}**`,async route=>{
    const request=route.request();
    if(new URL(request.url()).pathname!==activityPath)return route.continue();
    if(request.method()==='POST')postAttempts++;
    if(request.method()==='GET'&&rejectActivity){rejectActivity=false;return route.fulfill({status:503,json:{detail:{error_type:'fixture_unavailable'}}});}
    if(request.method()==='GET'&&holdNextActivity){holdNextActivity=false;const result=await route.fetch();expect(result.status()).toBe(200);markHeld();await release;return route.fulfill({response:result});}
    return route.continue();
  });
  await page.route(`**${reminderPath}`,async route=>{
    if(route.request().method()==='GET'&&rejectReminder){rejectReminder=false;return route.fulfill({status:503,json:{detail:{error_type:'fixture_unavailable'}}});}
    return route.continue();
  });
  const nav=page.getByRole('navigation',{name:'Навигация пространства'});
  const life=page.locator('.life-shell');
  const openLife=async()=>{const info=page.getByRole('button',{name:'Открыть информацию о пространстве'});await expect(info).toBeEnabled();if(await info.getAttribute('aria-expanded')==='false')await info.click();await nav.getByRole('link',{name:'Жизнь',exact:true}).click();await expect(page).toHaveURL(new RegExp(`/spaces/${uid}/life$`));await expect(life).toBeVisible();};
  const back=async()=>{await life.getByRole('link',{name:'В разговор',exact:true}).click();await expect(page).toHaveURL(chatUrl);await expect(life).toHaveCount(0);};
  const empty=life.getByText('Активностей пока нет',{exact:true});
  const card=(id)=>life.locator(`[id="activity-${id}"]`);
  const retry=life.getByRole('button',{name:'Повторить загрузку',exact:true});
  const seedTitle='Синтетическая встреча '+handle;
  const secondTitle='Синтетическая вторая встреча '+handle;
  const beginCreate=async title=>{
    await life.getByRole('button',{name:/Создать$/}).click();
    const form=life.locator('form.activity-form');
    await form.getByLabel('Название').fill(title);
    // Browser-local future date; test timezone may differ from host.
    const tomorrow=await page.evaluate(()=>{const d=new Date();d.setDate(d.getDate()+1);const local=new Date(d.getTime()-d.getTimezoneOffset()*60000);return local.toISOString().slice(0,16);});
    await form.locator('input[type="datetime-local"]').fill(tomorrow);
    return form.getByRole('button',{name:'Создать активность',exact:true});
  };
  const initially=activityResponse();
  await openLife();
  expect((await (await initially).json()).activities).toEqual([]);
  await expect(empty).toBeVisible();
  const seedSubmit=await beginCreate(seedTitle);
  const seeded=activityResponse('POST',201);
  const afterSeed=activityResponse();
  await seedSubmit.click();
  const seed=(await (await seeded).json()).activity;
  expect(seed.title).toBe(seedTitle);
  expect((await (await afterSeed).json()).activities).toEqual(expect.arrayContaining([expect.objectContaining({uid:seed.uid,title:seedTitle})]));
  await expect(card(seed.uid)).toBeVisible();
  expect(postAttempts).toBe(1);
  await back();
  rejectActivity=true;
  const failedActivity=activityResponse('GET',503);
  await openLife();
  await failedActivity;
  // Main renders false empty despite a real persisted activity; expected red.
  await expect(life.getByText(/Не удалось загрузить активности/)).toBeVisible();
  await expect(empty).toHaveCount(0);
  await expect(retry).toBeFocused();
  expect(postAttempts).toBe(1);
  const originalViewport=page.viewportSize();
  for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
    await page.setViewportSize({width,height:844});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width+1);
    for(const control of [retry,life.getByRole('link',{name:'В разговор',exact:true})]){const box=await control.boundingBox();expect(box.width).toBeGreaterThanOrEqual(44);expect(box.height).toBeGreaterThanOrEqual(44);}
    if(width===390)await page.screenshot({path:testInfo.outputPath('space-life-503.png')});
  }
  await page.setViewportSize(originalViewport);
  const recovered=activityResponse();
  await retry.press('Enter');
  expect((await (await recovered).json()).activities).toEqual(expect.arrayContaining([expect.objectContaining({uid:seed.uid,title:seedTitle})]));
  await expect(card(seed.uid)).toBeVisible();
  await back();
  rejectReminder=true;
  const failedReminder=reminderResponse(503);
  const listDuringFailure=activityResponse();
  await openLife();
  await failedReminder;
  expect((await (await listDuringFailure).json()).activities).toEqual(expect.arrayContaining([expect.objectContaining({uid:seed.uid})]));
  await expect(life.getByText(/Не удалось загрузить напоминания/)).toBeVisible();
  await expect(card(seed.uid)).toBeVisible();
  await expect(card(seed.uid).locator('.reminder-control')).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  holdNextActivity=true;
  const readyReminders=reminderResponse();
  try{
    await retry.click();await held;await readyReminders;
    await expect(life.getByText('Загружаем активности…')).toBeVisible();
    await expect(card(seed.uid)).toBeVisible();
  }finally{releaseHeld();}
  await expect(card(seed.uid).locator('.reminder-control')).toBeVisible();
  await expect(retry).toHaveCount(0);
  const submit=await beginCreate(secondTitle);
  rejectActivity=true;
  const created=activityResponse('POST',201);
  const refreshError=activityResponse('GET',503);
  await submit.click();
  const second=(await(await created).json()).activity;
  expect(second.title).toBe(secondTitle);
  await refreshError;
  await expect(life.getByText('Активность создана.',{exact:true})).toBeVisible();
  await expect(life.getByText(/Не удалось загрузить активности/)).toBeVisible();
  await expect(card(seed.uid)).toBeVisible();
  await expect(empty).toHaveCount(0);
  expect(postAttempts).toBe(2);
  // Reminders had previously loaded. Their next error must not expose stale
  // controls while the activity read itself recovers and shows both rows.
  rejectReminder=true;
  const staleReminder=reminderResponse(503);
  const final=activityResponse();
  await retry.click();
  await staleReminder;
  const records=(await(await final).json()).activities;
  expect(records.filter(x=>x.uid===seed.uid)).toHaveLength(1);
  expect(records.filter(x=>x.uid===second.uid)).toHaveLength(1);
  await expect(card(seed.uid)).toBeVisible();
  await expect(card(second.uid)).toBeVisible();
  await expect(life.getByText(/Не удалось загрузить напоминания/)).toBeVisible();
  await expect(card(seed.uid).locator('.reminder-control')).toBeHidden();
  await expect(card(second.uid).locator('.reminder-control')).toBeHidden();
  const confirmedReminders=reminderResponse();
  await retry.click();
  await confirmedReminders;
  await expect(card(seed.uid).locator('.reminder-control')).toBeVisible();
  await expect(card(second.uid).locator('.reminder-control')).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(postAttempts).toBe(2);
  await back();
});
