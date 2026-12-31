import { expect, test } from '@playwright/test';

// Route interception must reach the network. A service worker may own the
// request before Playwright can fulfill the controlled 503 (not a PWA test).
test.use({ serviceWorkers: 'block' });

// Fresh synthetic Accounts; all successful reads and writes go through the
// real local API. Two deliberate failures and one held real response exercise the view.
test('Persona style never edits invented defaults after an unavailable read', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  expect(['127.0.0.1', 'localhost']).toContain(new URL(testInfo.project.use.baseURL).hostname);
  const handle = 'pwstyle' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const password = 'BrowserGate-2026!';
  const register = async (login, name) => {
    await page.getByLabel('Как вас называть?').fill(name);
    await page.getByLabel('Уникальный адрес').fill(login);
    await page.getByRole('button', { name: 'Продолжить' }).click();
    await page.getByLabel('Пароль', { exact: true }).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button', { name: 'Войти в PubChat' }).click();
    await expect(page).toHaveURL(/\/$/);
  };
  await page.goto('/registration', { waitUntil: 'domcontentloaded' });
  await register(handle, 'Стиль — синтетический тест');
  const menu = async (name) => {
    await page.locator('.persona-trigger').click();
    // WebKit exposes the Font Awesome glyph in the accessible name once
    // the icon font resolves. Match the exact visible label's suffix in
    // the actual open Persona menu, not a document-wide text selector.
    const item = page.getByRole('menu').getByRole('menuitem', { name: new RegExp(`${name}$`) });
    await expect(item).toHaveCount(1);
    await item.click();
    await expect(page).toHaveURL(name === 'Мой образ' ? /\/profile\/[0-9a-f-]+$/ : /\/persona-style$/);
    await expect(page.locator('.app-content > .route-view-frame')).toHaveCount(1);
    await expect(page.locator('.ui-route-enter-active,.ui-route-leave-active')).toHaveCount(0);
  };
  const endpoint = '**/api/appearance/v1/me/persona';
  const response = (method, status = 200) => page.waitForResponse(r => r.url().endsWith('/api/appearance/v1/me/persona') && r.request().method() === method && r.status() === status);
  const studio = page.locator('.studio-shell');
  const form = studio.locator('form.studio-card');
  const save = form.getByRole('button', { name: 'Сохранить стиль' });
  const status = form.getByPlaceholder('Например: Сегодня хочется лёгких разговоров');
  const assertCustom = async (value) => {
    await expect(form.getByRole('button', { name: 'Лес', exact: true })).toHaveClass(/active/);
    await expect(form.getByRole('button', { name: /Ночь/ })).toHaveClass(/active/);
    await expect(form.getByRole('button', { name: 'Двойная', exact: true })).toHaveClass(/active/);
    await expect(status).toHaveValue(value);
  };
  const original = 'Синтетический сохранённый стиль';
  const edited = 'Синтетический изменённый стиль';
  let rejectGet = false, rejectPatch = false, patchAttempts = 0;
  let holdNextGet = false, heldRequest, releaseHeld, markHeld;
  const held = new Promise(resolve => { markHeld = resolve; });
  const release = new Promise(resolve => { releaseHeld = resolve; });
  await page.route(endpoint, async route => {
    if (route.request().method() === 'GET' && holdNextGet) {
      holdNextGet = false;
      heldRequest = route.request();
      const result = await route.fetch();
      expect(result.status()).toBe(200);
      markHeld((await result.json()).appearance);
      await release;
      return route.fulfill({ response: result });
    }
    if (route.request().method() === 'GET' && rejectGet) {
      rejectGet = false;
      return route.fulfill({ status: 503, json: { detail: { error_type: 'fixture_unavailable' } } });
    }
    if (route.request().method() === 'PATCH') {
      patchAttempts++;
      if (rejectPatch) {
        rejectPatch = false;
        return route.fulfill({ status: 503, json: { detail: { error_type: 'fixture_unavailable' } } });
      }
    }
    await route.continue();
  });
  const initial = response('GET');
  await menu('Стиль образа');
  await initial;
  await form.getByRole('button', { name: 'Лес', exact: true }).click();
  await form.getByRole('button', { name: /Ночь/ }).click();
  await form.getByRole('button', { name: 'Двойная', exact: true }).click();
  await status.fill(original);
  const seeded = response('PATCH');
  await save.click();
  const stored = (await (await seeded).json()).appearance;
  expect(stored).toMatchObject({accent_preset:'forest',background_preset:'night',avatar_frame_preset:'double',status_line:original});
  await expect(studio.getByText('Стиль Persona сохранён.')).toBeVisible();
  await menu('Мой образ');
  const ownProfileUrl = page.url();
  expect(new URL(ownProfileUrl).pathname).toMatch(/^\/profile\/[0-9a-f-]+$/);
  rejectGet = true;
  const failed = response('GET',503);
  await menu('Стиль образа');
  await failed;
  await expect(studio.getByText('Не удалось загрузить настройки образа.')).toBeVisible();
  // Old code displays hardcoded defaults and an enabled Save here. This
  // assertion is deliberately red on main, without overwriting even fixture data.
  await expect(form).toHaveCount(0);
  await expect(studio.locator('.preview')).toHaveCount(0);
  expect(patchAttempts).toBe(1);
  const retry=studio.getByRole('button',{name:'Повторить',exact:true});
  await expect(retry).toBeFocused();
  const back=studio.getByRole('link',{name:'Вернуться к профилю'});
  await expect(back).toBeVisible();
  const originalViewport=page.viewportSize();
  for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
    await page.setViewportSize({width,height:844});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width+1);
    for(const control of [retry,back]){const box=await control.boundingBox();expect(box.width).toBeGreaterThanOrEqual(44);expect(box.height).toBeGreaterThanOrEqual(44);}
    if(width===390)await page.screenshot({path:testInfo.outputPath('persona-style-read-error.png')});
  }
  await page.setViewportSize(originalViewport);
  const recovered=response('GET');
  await retry.press('Enter');
  expect((await (await recovered).json()).appearance).toMatchObject(stored);
  await assertCustom(original);
  await status.fill(edited);
  rejectPatch=true;
  const rejected=response('PATCH',503);
  await save.click();
  await rejected;
  await expect(studio.getByText('Не удалось сохранить стиль.')).toBeVisible();
  await assertCustom(edited);
  await expect(save).toBeEnabled();
  expect(patchAttempts).toBe(2);
  const saved=response('PATCH');
  await save.click();
  expect((await (await saved).json()).appearance).toMatchObject({...stored,status_line:edited,updated_at:expect.any(String)});
  await expect(studio.getByText('Стиль Persona сохранён.')).toBeVisible();
  expect(patchAttempts).toBe(3);
  await back.click();
  await expect(page).toHaveURL(ownProfileUrl);
  const finalRead=response('GET');
  await menu('Стиль образа');
  expect((await (await finalRead).json()).appearance).toMatchObject({persona_uid:stored.persona_uid,accent_preset:'forest',background_preset:'night',avatar_frame_preset:'double',status_line:edited});
  await assertCustom(edited);

  // Hold a real response for Account A, navigate away via real logout, and
  // register a different Account in the same SPA document. Do not invent
  // either projection; the held reply contains A's persisted custom style.
  await menu('Мой образ');
  holdNextGet = true;
  await menu('Стиль образа');
  expect(await held).toMatchObject({persona_uid:stored.persona_uid,status_line:edited});
  await expect(studio.getByText('Загружаем стиль…')).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(studio.locator('.preview')).toHaveCount(0);
  try {
    await page.locator('.persona-trigger').click();
    await page.getByRole('menu').getByRole('menuitem', {name:'Выйти',exact:true}).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator('.app-content > .route-view-frame')).toHaveCount(1);
    await expect(page.locator('.ui-route-enter-active,.ui-route-leave-active')).toHaveCount(0);
    const signup = page.locator('.route-view-frame main[aria-labelledby="login-title"]').getByRole('link',{name:'Создать образ',exact:true});
    await expect(signup).toHaveCount(1);
    await signup.click();
    await expect(page).toHaveURL(/\/registration$/);
    await register(handle+'b','Стиль — второй синтетический тест');
    const newRead = response('GET');
    await menu('Стиль образа');
    const second = (await (await newRead).json()).appearance;
    expect(second.persona_uid).not.toBe(stored.persona_uid);
    expect(second).toMatchObject({accent_preset:'plum',background_preset:'soft',avatar_frame_preset:'none',status_line:null});
    await expect(status).toHaveValue('');
    const oldArrival = page.waitForResponse(r=>r.request() === heldRequest && r.status() === 200);
    releaseHeld();
    expect((await (await oldArrival).json()).appearance).toMatchObject({persona_uid:stored.persona_uid,status_line:edited});
    await expect(status).toHaveValue('');
    await expect(studio.locator('.preview')).not.toContainText(edited);
    await expect(form.getByRole('button',{name:'Слива',exact:true})).toHaveClass(/active/);
    await expect(form.getByRole('button',{name:/Мягкий/})).toHaveClass(/active/);
    await expect(form.getByRole('button',{name:'Без рамки',exact:true})).toHaveClass(/active/);
    expect(patchAttempts).toBe(3);
  } finally { releaseHeld(); }
});

// The appearance endpoint is intentionally primary-only on this API version.
// Exercise actual selected Persona and real acknowledgement ordering separately.
const appearancePath='/api/appearance/v1/me/persona';
const styleReply=(page,method,status=200)=>page.waitForResponse(r=>new URL(r.url()).pathname===appearancePath&&r.request().method()===method&&r.status()===status);
const freshStyleAccount=async(page,testInfo)=>{
  expect(['127.0.0.1','localhost']).toContain(new URL(testInfo.project.use.baseURL).hostname);
  const handle='pwr01'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  await page.goto('/registration',{waitUntil:'domcontentloaded'});
  await page.getByLabel('Как вас называть?').fill('Стиль R01 — основной');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  return handle;
};
const openStyleMenu=async(page,name)=>{
  await page.locator('.persona-trigger').click();
  const item=page.getByRole('menu').getByRole('menuitem',{name:new RegExp(`${name}$`)});
  await expect(item).toHaveCount(1);
  await item.click();
  await expect(page).toHaveURL(name==='Мой образ'?/\/profile\/[0-9a-f-]+$/:/\/persona-style$/);
  await expect(page.locator('.app-content > .route-view-frame')).toHaveCount(1);
  await expect(page.locator('.ui-route-enter-active,.ui-route-leave-active')).toHaveCount(0);
};

test('R01 secondary Persona cannot edit the primary appearance or a mismatched projection',async({page},testInfo)=>{
  test.setTimeout(120000);page.setDefaultTimeout(15000);
  const handle=await freshStyleAccount(page,testInfo);
  const studio=page.locator('.studio-shell'), form=studio.locator('form.studio-card');
  const status=form.getByPlaceholder('Например: Сегодня хочется лёгких разговоров');
  let patchAttempts=0;
  page.on('request',r=>{if(new URL(r.url()).pathname===appearancePath&&r.method()==='PATCH')patchAttempts++;});
  const initial=styleReply(page,'GET');await openStyleMenu(page,'Стиль образа');
  const primary=(await(await initial).json()).appearance;
  await status.fill('Основной синтетический стиль');
  const seeded=styleReply(page,'PATCH');await form.getByRole('button',{name:'Сохранить стиль'}).click();
  const stored=(await(await seeded).json()).appearance;
  expect(stored.persona_uid).toBe(primary.persona_uid);
  await expect(studio.getByText('Стиль Persona сохранён.')).toBeVisible();
  await openStyleMenu(page,'Мой образ');
  const switcher=page.locator('.persona-switcher');
  const create=switcher.locator('form.persona-switcher__create');
  await create.getByLabel('Handle').fill(handle+'secondary');
  await create.getByLabel('Отображаемое имя').fill('Стиль R01 — дополнительный');
  const created=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/identity/v2/personas'&&r.request().method()==='POST'&&r.status()===201);
  await create.getByRole('button',{name:'Создать образ'}).click();
  const secondary=(await(await created).json()).persona;
  expect(secondary.is_primary).toBe(false);expect(secondary.uid).not.toBe(primary.persona_uid);
  const secondaryRow=switcher.getByRole('listitem').filter({hasText:'Стиль R01 — дополнительный'});
  const activated=page.waitForResponse(r=>new URL(r.url()).pathname===`/api/identity/v2/personas/${secondary.uid}/activate`&&r.status()===200);
  await secondaryRow.getByRole('button',{name:'Выбрать'}).click();
  const activationReply=await activated;
  expect((await activationReply.json()).persona).toMatchObject({uid:secondary.uid,is_primary:false});
  await expect(secondaryRow.getByText('Активен',{exact:true})).toBeVisible();
  const requestHeaders=await activationReply.request().allHeaders();
  const headers={authorization:requestHeaders.authorization,...(requestHeaders['x-pubchat-device-id']?{'x-pubchat-device-id':requestHeaders['x-pubchat-device-id']}:{})};
  // Use only authenticated synthetic Account's read requests; no write to a
  // mismatched target. The real session still selects secondary, while the
  // primary-only appearance read intentionally returns the primary projection.
  const session=await page.context().request.get('/api/identity/v2/me',{headers});
  expect(session.status()).toBe(200);
  expect((await session.json()).persona).toMatchObject({uid:secondary.uid,is_primary:false});
  const realPrimaryRead=await page.context().request.get(appearancePath,{headers});
  expect(realPrimaryRead.status()).toBe(200);
  expect((await realPrimaryRead.json()).appearance).toMatchObject(stored);
  await openStyleMenu(page,'Стиль образа');
  await expect(studio.getByText('Загружаем стиль…')).toHaveCount(0);
  // Exact old #232 renders the primary editor while active secondary.
  await expect(form).toHaveCount(0);
  await expect(studio.locator('.preview')).toHaveCount(0);
  await expect(studio.getByText('Оформление доступно только основному образу.')).toBeVisible();
  expect(patchAttempts).toBe(1);
  await studio.getByRole('link',{name:'Вернуться к профилю'}).click();
  await expect(page).toHaveURL(/\/profile\/[0-9a-f-]+$/);
  const primaryRow=switcher.getByRole('listitem').filter({hasText:'Стиль R01 — основной'});
  const primaryActivation=page.waitForResponse(r=>new URL(r.url()).pathname===`/api/identity/v2/personas/${primary.persona_uid}/activate`&&r.status()===200);
  await primaryRow.getByRole('button',{name:'Выбрать'}).click();
  expect((await(await primaryActivation).json()).persona).toMatchObject({uid:primary.persona_uid,is_primary:true});
  await expect(primaryRow.getByText('Активен',{exact:true})).toBeVisible();
  // Even a successful but mismatched projection must never enable editing.
  await page.route(`**${appearancePath}`,async route=>{
    const result=await route.fetch();const body=await result.json();
    expect(body.appearance.persona_uid).toBe(primary.persona_uid);
    await route.fulfill({response:result,json:{...body,appearance:{...body.appearance,persona_uid:secondary.uid}}});
  },{times:1});
  const mismatch=styleReply(page,'GET');await openStyleMenu(page,'Стиль образа');
  expect((await(await mismatch).json()).appearance.persona_uid).toBe(secondary.uid);
  await expect(studio.getByText('Не удалось загрузить настройки образа.')).toBeVisible();
  await expect(form).toHaveCount(0);await expect(studio.locator('.preview')).toHaveCount(0);
  const retry=studio.getByRole('button',{name:'Повторить',exact:true});await expect(retry).toBeFocused();
  const recovered=styleReply(page,'GET');await retry.click();
  expect((await(await recovered).json()).appearance).toMatchObject(stored);
  await expect(status).toHaveValue(stored.status_line);expect(patchAttempts).toBe(1);
  // The write is genuinely sent only while the primary is verified; corrupt
  // just its synthetic acknowledgement's UID. No subsequent write may be
  // offered until an authoritative primary read confirms what was persisted.
  const acknowledgementText='Синтетическое сохранение с неверным ACK';
  await status.fill(acknowledgementText);
  await page.route(`**${appearancePath}`,async route=>{
    expect(route.request().method()).toBe('PATCH');
    const result=await route.fetch();const body=await result.json();
    expect(result.status()).toBe(200);
    expect(body.appearance).toMatchObject({persona_uid:primary.persona_uid,status_line:acknowledgementText});
    await route.fulfill({response:result,json:{...body,appearance:{...body.appearance,persona_uid:secondary.uid}}});
  },{times:1});
  const wrongAck=styleReply(page,'PATCH');
  await form.getByRole('button',{name:'Сохранить стиль'}).click();
  expect((await(await wrongAck).json()).appearance.persona_uid).toBe(secondary.uid);
  await expect(studio.getByText('Не удалось подтвердить сохранение стиля текущего образа.')).toBeVisible();
  await expect(form).toHaveCount(0);await expect(studio.locator('.preview')).toHaveCount(0);
  await expect(retry).toBeFocused();expect(patchAttempts).toBe(2);
  const authoritative=styleReply(page,'GET');await retry.click();
  expect((await(await authoritative).json()).appearance).toMatchObject({persona_uid:primary.persona_uid,status_line:acknowledgementText});
  await expect(status).toHaveValue(acknowledgementText);expect(patchAttempts).toBe(2);
});

test('R01 late successful save never overwrites newer Persona draft revision',async({page},testInfo)=>{
  test.setTimeout(120000);page.setDefaultTimeout(15000);
  await freshStyleAccount(page,testInfo);
  const studio=page.locator('.studio-shell'),form=studio.locator('form.studio-card');
  const status=form.getByPlaceholder('Например: Сегодня хочется лёгких разговоров');
  const save=form.getByRole('button',{name:'Сохранить стиль'});
  let holdNext=true,markHeld,releaseHeld,patchAttempts=0;
  const held=new Promise(resolve=>{markHeld=resolve;});const release=new Promise(resolve=>{releaseHeld=resolve;});
  await page.route(`**${appearancePath}`,async route=>{
    if(route.request().method()!=='PATCH')return route.continue();
    patchAttempts++;
    if(!holdNext)return route.continue();
    holdNext=false;
    const result=await route.fetch();expect(result.status()).toBe(200);markHeld((await result.json()).appearance);
    await release;return route.fulfill({response:result});
  });
  const initial=styleReply(page,'GET');await openStyleMenu(page,'Стиль образа');
  const primary=(await(await initial).json()).appearance;
  await status.fill('Первая синтетическая редакция');
  await form.getByRole('button',{name:'Лес',exact:true}).click();
  const first=styleReply(page,'PATCH');await save.click();
  try{
    expect(await held).toMatchObject({persona_uid:primary.persona_uid,accent_preset:'forest',status_line:'Первая синтетическая редакция'});
    await expect(form.getByRole('button',{name:'Сохраняем…'})).toBeDisabled();
    await status.fill('Новая синтетическая редакция');
    await form.getByRole('button',{name:'Океан',exact:true}).click();
    releaseHeld();
    expect((await(await first).json()).appearance).toMatchObject({accent_preset:'forest',status_line:'Первая синтетическая редакция'});
    await expect(save).toBeEnabled();
    // Exact old #232 applies the previous reply over both newer edits.
    await expect(status).toHaveValue('Новая синтетическая редакция');
    await expect(form.getByRole('button',{name:'Океан',exact:true})).toHaveClass(/active/);
    await expect(studio.getByText('Предыдущий стиль сохранён. Новые изменения не сохранены.')).toBeVisible();
    expect(patchAttempts).toBe(1);
    const next=styleReply(page,'PATCH');await save.click();
    expect((await(await next).json()).appearance).toMatchObject({persona_uid:primary.persona_uid,accent_preset:'ocean',status_line:'Новая синтетическая редакция'});
    await expect(studio.getByText('Стиль Persona сохранён.')).toBeVisible();
    await openStyleMenu(page,'Мой образ');
    const proof=styleReply(page,'GET');await openStyleMenu(page,'Стиль образа');
    expect((await(await proof).json()).appearance).toMatchObject({persona_uid:primary.persona_uid,accent_preset:'ocean',status_line:'Новая синтетическая редакция'});
    await expect(status).toHaveValue('Новая синтетическая редакция');expect(patchAttempts).toBe(2);
  }finally{releaseHeld();}
});
