import { expect, test } from '@playwright/test';

const PASSWORD = 'BrowserGate-2026!';

const projectHandle = (projectName) => {
  const suffix = Date.now().toString(36);
  const project = projectName.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 10);
  return `pw${project}${suffix}`.slice(0, 30);
};

const assertNoPersistedBearer = async (page) => {
  const persisted = await page.evaluate(() => ({
    accessToken: localStorage.getItem('access_token'),
    sessionToken: sessionStorage.getItem('access_token'),
  }));
  expect(persisted.accessToken).toBeNull();
  expect(persisted.sessionToken).toBeNull();
};

const logout = async (page) => {
  const routeProgress = page.locator('.route-progress');
  await expect(routeProgress).toHaveCount(0);

  const trigger = page.locator('.persona-trigger');
  await expect(trigger).toBeVisible();
  await trigger.focus();
  await trigger.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  const logoutItem = page.getByRole('menuitem', { name: 'Выйти' });
  await expect(logoutItem).toBeVisible();
  await logoutItem.focus();
  await logoutItem.press('Enter');
  await expect(page).toHaveURL(/\/login$/);
};

test('registration, refresh rotation, logout and login survive real browser cookie rules', async ({ page, context }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));

  await page.addInitScript(() => {
    window.__pubchatNotificationPermissionRequests = 0;
    if ('Notification' in window && typeof Notification.requestPermission === 'function') {
      Notification.requestPermission = async () => {
        window.__pubchatNotificationPermissionRequests += 1;
        return Notification.permission;
      };
    }
  });

  const handle = projectHandle(testInfo.project.name);
  const displayName = `Browser ${testInfo.project.name}`;

  await page.goto('/registration');
  await expect(page.getByRole('heading', { name: 'Создайте свой образ' })).toBeVisible();

  await page.getByLabel('Как вас называть?').fill(displayName);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', { name: 'Продолжить' }).click();

  await page.getByLabel('Пароль', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Повторите пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.persona-trigger')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Найдите место, куда хочется вернуться' })).toBeVisible();
  // Browser/PWA status bar must follow the current approved light/dark tokens.
  const themeMeta = page.locator('meta[name="theme-color"]');
  await expect(themeMeta).toHaveAttribute('content', '#F7F8FE');
  await page.getByRole('button', { name: 'Включить тёмную тему' }).click();
  await expect(themeMeta).toHaveAttribute('content', '#0F1426');
  await page.getByRole('button', { name: 'Включить светлую тему' }).click();
  await expect(themeMeta).toHaveAttribute('content', '#F7F8FE');
  await expect(page.locator('main')).toHaveCount(1);
  const filtersButton = page.getByRole('button', { name: /Фильтры/ });
  await filtersButton.click();
  const filterDialog = page.getByRole('dialog', { name: 'Фильтры пространств' });
  await expect(filterDialog).toBeVisible();
  await filterDialog.getByRole('group', { name: 'Формат общения' }).getByRole('button', { name: 'Игры' }).click();
  const categoryGroup = filterDialog.getByRole('group', { name: 'Категории' });
  await expect(categoryGroup.getByRole('button', { name: 'Дизайн' })).toBeVisible();
  await categoryGroup.getByRole('button', { name: 'Дизайн' }).click();
  await expect(categoryGroup.getByRole('button', { name: 'Дизайн' })).toHaveAttribute('aria-pressed', 'true');
  await filterDialog.getByRole('button', { name: 'Показать пространства' }).click();
  await expect(filterDialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Сбросить', exact: true }).click();
  await assertNoPersistedBearer(page);

  const refreshCookie = (await context.cookies()).find((item) => item.name === 'refresh_token');
  expect(refreshCookie).toBeTruthy();
  expect(refreshCookie.httpOnly).toBe(true);
  expect(refreshCookie.sameSite).toBe('Lax');

  // Full reload destroys the in-memory access token. The SPA must recover using
  // the HttpOnly refresh cookie plus a newly bootstrapped CSRF header proof.
  const refreshResponse = page.waitForResponse(
    (response) => response.url().includes('/api/identity/v2/refresh') && response.status() === 200,
  );
  await page.reload();
  await refreshResponse;
  await expect(page.locator('.persona-trigger')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Найдите место, куда хочется вернуться' })).toBeVisible();
  await assertNoPersistedBearer(page);

  // Enter a real room through SPA navigation. This guards the mobile regression
  // where the shell stayed visible but the routed room content disappeared
  // until a full page reload.
  const spaceName = `Browser room ${testInfo.project.name} ${Date.now().toString(36)}`;
  await page.getByRole('button', { name: 'Создать пространство' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Создать пространство' })).toBeVisible();
  await page.getByLabel('Название').fill(spaceName);
  await page.getByRole('dialog', { name: 'Создать пространство' })
    .getByRole('button', { name: 'Создать пространство' }).click();

  await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
  await expect(page.getByRole('heading', { name: spaceName })).toBeVisible();
  await expect(page.locator('.route-view-frame')).toHaveCount(1);
  await expect(page.locator('main')).toHaveCount(1);

  if (['mobile-chromium', 'iphone-webkit'].includes(testInfo.project.name)) {
    // The title can render while MainView still opens the realtime session
    // and loads the member-space list. Check the actual conversation surfaces,
    // not the intermediate loading skeleton (which deliberately has no composer).
    await expect(page.locator('.space-loading')).toHaveCount(0);
    await expect(page.locator('.conversation-area > .composer')).toBeVisible();
    await expect(page.locator('.app-shell')).toHaveCount(1);
    await expect(page.locator('.mobile-nav')).toHaveCount(1);
    const viewport = await page.evaluate(() => {
      const root = document.documentElement;
      const room = document.querySelector('.space-shell')?.getBoundingClientRect();
      const nav = document.querySelector('.mobile-nav')?.getBoundingClientRect();
      return {
        innerHeight: window.innerHeight,
        scrollHeight: Math.max(root.scrollHeight, document.body.scrollHeight),
        roomBottom: room?.bottom ?? null,
        navTop: nav?.top ?? null,
        navHidden: getComputedStyle(document.querySelector('.mobile-nav')).display === 'none',
      };
    });
    expect(viewport.scrollHeight).toBeLessThanOrEqual(viewport.innerHeight + 2);
    expect(viewport.roomBottom).not.toBeNull();
    expect(viewport.navTop).not.toBeNull();
    expect(viewport.navHidden).toBe(true);
    expect(viewport.roomBottom).toBeLessThanOrEqual(viewport.innerHeight + 2);
    expect(viewport.roomBottom).toBeGreaterThanOrEqual(viewport.innerHeight - 2);
    // The global landing-page bg.webp must never appear in narrow Space chats.
    // This exposed a striped 10–20px gap above bottom nav on real Android Chrome.
    const surfaces = await page.evaluate(() => {
      const shell = document.querySelector('.app-shell');
      const nav = document.querySelector('.mobile-nav');
      const composer = document.querySelector('.conversation-area > .composer');
      const styles = (element) => ({
        image: getComputedStyle(element).backgroundImage,
        color: getComputedStyle(element).backgroundColor,
      });
      return {
        body: styles(document.body),
        shell: styles(shell),
        nav: styles(nav),
        composer: styles(composer),
      };
    });
    for (const [surfaceName, style] of Object.entries(surfaces)) {
      expect(style.image, `${surfaceName} should have no illustration`).toBe('none');
      expect(style.color, `${surfaceName} should have solid surface color`).not.toBe('rgba(0, 0, 0, 0)');
    }
    await expect(page.locator('.mobile-nav a')).toHaveCount(5);
    await expect(page.locator('.conversation-area > .live-presence')).toBeHidden();
    const input = await page.getByPlaceholder('Сообщение', { exact: true }).boundingBox();
    expect(input?.width).toBeGreaterThan(105);
  }

  // Room management stays inside the same mounted conversation, including mobile.
  const composer = page.getByPlaceholder('Сообщение', { exact: true });
  await expect(composer).toBeEnabled();
  await composer.fill('Unsent room draft');
  await page.evaluate(() => { window.__roomConversation = document.querySelector('.conversation-area'); });
  await page.getByRole('button', { name: 'Открыть информацию о пространстве' }).click();
  const roomPanel = page.getByRole('complementary', { name: 'Информация о пространстве' });
  const roomNavigation = roomPanel.getByRole('navigation', { name: 'Навигация пространства' });
  await expect(roomNavigation).toBeVisible();
  await expect(page.locator('.app-shell > .space-context-nav')).toHaveCount(0);
  await roomNavigation.getByRole('link', { name: 'Центр', exact: true }).click();
  await expect(roomPanel.getByPlaceholder('Например: Без личных оскорблений')).toBeVisible();
  await roomPanel.getByPlaceholder('Например: Без личных оскорблений').fill('Browser room rule');
  await roomPanel.getByPlaceholder('Коротко объясните правило и зачем оно нужно').fill('Rule from the room panel');
  await roomPanel.getByRole('button', { name: 'Добавить правило' }).click();
  await expect(roomPanel.getByRole('heading', { name: 'Browser room rule' })).toBeVisible();
  await roomNavigation.getByRole('link', { name: 'Модерация', exact: true }).click();
  await expect(roomPanel.getByRole('button', { name: /Жалобы/ })).toBeVisible();
  expect(await page.evaluate(() => window.__roomConversation === document.querySelector('.conversation-area'))).toBe(true);
  await roomPanel.getByRole('button', { name: 'Закрыть панель' }).click();
  await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
  await expect(composer).toHaveValue('Unsent room draft');

  // Verify a cold deep link in its own page instead of destroying the
  // authenticated room document while it may still have read requests in
  // flight. WebKit can report the normal unload cancellation as a page error
  // ("due to access control checks"), hiding genuine application failures.
  // The second tab shares the real HttpOnly session and must bootstrap itself.
  const roomUrl = page.url();
  const deepLinkPage = await context.newPage();
  const deepLinkErrors = [];
  deepLinkPage.on('pageerror', (error) => deepLinkErrors.push(String(error)));
  await deepLinkPage.goto(`${roomUrl}/moderation`);
  await expect(deepLinkPage.locator('.space-shell')).toBeVisible();
  await expect(deepLinkPage.locator('.space-panel--workspace')).toBeVisible();
  expect(deepLinkErrors).toEqual([]);
  await deepLinkPage.close();

  // Test actual SPA route navigation without tearing down the document:
  // a route switch must preserve auth, realtime lifecycle and the shell.
  if (['mobile-chromium', 'iphone-webkit'].includes(testInfo.project.name)) {
    await page.getByRole('button', { name: 'Назад к пространствам' }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.mobile-nav a:visible')).toHaveCount(5);
  }
  const messengerLink = page.locator('a[href="/messenger"]:visible').first();
  await expect(messengerLink).toBeVisible();
  await messengerLink.click();
  await expect(page).toHaveURL(/\/messenger$/);
  await expect(page.locator('a[href="/messenger"]:visible').first()).toBeVisible();

  // Friendship Hub: the native and Web clients share the same Account-based
  // friend-request contract. Verify authenticated navigation and all three
  // consent states without relying on synthetic server responses.
  const peopleLink = page.locator('a[href="/people"]:visible').first();
  await peopleLink.click();
  await expect(page).toHaveURL(new RegExp('/people$'));
  await page.getByRole('link', { name: 'Друзья и заявки' }).click();
  await expect(page).toHaveURL(new RegExp('/friends$'));
  await expect(page.getByRole('heading', { name: 'Друзья и заявки' })).toBeVisible();
  const socialNav = page.getByRole('navigation', { name: 'Разделы дружбы' });
  await socialNav.getByRole('button', { name: 'Исходящие' }).click();
  await socialNav.getByRole('button', { name: 'Друзья', exact: true }).click();
  await socialNav.getByRole('button', { name: 'Входящие' }).click();
  await expect(socialNav.getByRole('button', { name: 'Входящие' })).toHaveAttribute('aria-current', 'page');

  // Browser defaults differ in headless environments, so permission state is not
  // a reliable prompt signal. Count direct requestPermission calls instead.
  const permissionRequests = await page.evaluate(
    () => window.__pubchatNotificationPermissionRequests || 0,
  );
  expect(permissionRequests).toBe(0);

  if (testInfo.project.name === 'iphone-webkit') {
    // The promotion used to intercept the actual privacy save in a narrow
    // profile form. Keep it visible and use the real control/backend.
    await page.locator('.mobile-nav').getByRole('link', {name:'Профиль'}).tap();
    await page.getByRole('button', {name:'Настроить образ'}).tap();
    const prompt = page.getByRole('region', {name:'PubChat можно установить'});
    await expect(prompt).toBeVisible();
    await page.getByLabel('Кто может начинать личный диалог').selectOption('everyone');
    const saveButton = page.getByRole('button', {name:'Сохранить изменения'});
    const layout = await page.evaluate(() => ({
      saveBottom: [...document.querySelectorAll('button')].find(el=>el.textContent.trim()==='Сохранить изменения').getBoundingClientRect().bottom,
      promptTop: document.querySelector('.install-prompt').getBoundingClientRect().top,
    }));
    expect(layout.promptTop).toBeGreaterThanOrEqual(layout.saveBottom - 1);
    const [saved] = await Promise.all([
      page.waitForResponse(r=>r.url().endsWith('/identity/v2/privacy')&&r.request().method()==='PATCH',{timeout:10000}),
      saveButton.tap({timeout:5000}),
    ]);
    expect(saved.ok()).toBe(true);
    await expect(page.getByText('Изменения сохранены.',{exact:true})).toBeVisible();
    await expect(prompt).toBeVisible();
  }

  await logout(page);
  expect((await context.cookies()).some((item) => item.name === 'refresh_token')).toBe(false);
  await assertNoPersistedBearer(page);

  // Login itself is another unsafe request and must work without relying on a
  // mount-time race for CSRF bootstrap.
  await page.getByLabel('Логин или email').fill(handle);
  await page.getByLabel('Пароль').fill(PASSWORD);
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('.persona-trigger')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Найдите место, куда хочется вернуться' })).toBeVisible();
  await assertNoPersistedBearer(page);

  expect(pageErrors).toEqual([]);
});

// Real authenticated response, intentionally withheld at the browser transport.
// A document/view exit must explicitly abort the request, not mask an error.
test('discovery cancels pending appearance reads on reload and logout', async ({ page, context }, testInfo) => {
  test.setTimeout(90_000);
  const pageErrors = [], discoveryErrors = [];
  const failedRequests = new WeakMap();
  page.on('requestfailed', request => failedRequests.set(request, request.failure()?.errorText));
  let refreshRequests = 0;
  const companionRequests = new Set();
  page.on('request', request => {
    if (request.url().endsWith('/api/identity/v2/refresh')) refreshRequests++;
    if (request.url().includes('/api/') && !request.url().endsWith('/api/appearance/v1/spaces/batch')) companionRequests.add(request);
  });
  page.on('requestfinished', request => companionRequests.delete(request));
  page.on('requestfailed', request => companionRequests.delete(request));
  const waitCompanionRequests = () => expect.poll(() => companionRequests.size).toBe(0);
  const waitRoomMembers = () => ['active', 'pending'].map(status => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname.includes('/api/spaces/v1/') && url.pathname.endsWith('/members') && url.searchParams.get('status') === status;
  }));
  const waitRead = async pending => {
    const response = await pending;
    expect(response.ok()).toBe(true);
    expect(await response.finished()).toBeNull();
  };
  const waitCategories = () => page.waitForResponse(response => response.url().endsWith('/api/spaces/v1/categories'));
  page.on('pageerror', error => pageErrors.push(String(error)));
  page.on('console', message => {
    if (message.type() === 'error' && message.text().includes('Не удалось загрузить оформление пространств')) discoveryErrors.push(message.text());
  });
  await page.addInitScript(() => {
    // Only this controlled response test disables SW registration.
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
    const {open, abort} = XMLHttpRequest.prototype, appearance = new WeakSet();
    const {addEventListener, removeEventListener} = EventTarget.prototype, unload = new Set();
    window.__discoveryTestUnloadListeners = () => unload.size;
    EventTarget.prototype.addEventListener = function(type, handler, ...args) {
      if (this === window && type === 'beforeunload') unload.add(handler);
      return addEventListener.call(this, type, handler, ...args);
    };
    EventTarget.prototype.removeEventListener = function(type, handler, ...args) {
      if (this === window && type === 'beforeunload') unload.delete(handler);
      return removeEventListener.call(this, type, handler, ...args);
    };
    window.addEventListener('pageshow', event => {
      if (event.persisted) sessionStorage.setItem('discovery-test-restored', 'true');
    });
    XMLHttpRequest.prototype.open = function(method, url, ...args) {
      if (String(url).endsWith('/api/appearance/v1/spaces/batch')) appearance.add(this);
      return open.call(this, method, url, ...args);
    };
    XMLHttpRequest.prototype.abort = function(...args) {
      if (appearance.has(this)) sessionStorage.setItem('discovery-test-aborts', String(Number(sessionStorage.getItem('discovery-test-aborts') || 0) + 1));
      return abort.apply(this, args);
    };
  });
  const handle = projectHandle(testInfo.project.name + 'cancel');
  await page.goto('/registration');
  await expect(page.getByRole('heading', {name:'Создайте свой образ'})).toBeVisible();
  // Vue Router already owns a document-level scroll-restoration listener.
  const baselineUnload = await page.evaluate(() => window.__discoveryTestUnloadListeners());
  await page.getByLabel('Как вас называть?').fill('Discovery cancellation fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', {name:'Продолжить'}).click();
  await page.getByLabel('Пароль', {exact:true}).fill(PASSWORD);
  await page.getByLabel('Повторите пароль').fill(PASSWORD);
  await page.getByRole('button', {name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  const name = `Discovery cancellation ${handle}`;
  await page.getByRole('button', {name:'Создать пространство'}).first().click();
  await page.getByLabel('Название').fill(name);
  const initialMembers = waitRoomMembers();
  await page.getByRole('dialog', {name:'Создать пространство'}).getByRole('button', {name:'Создать пространство'}).click();
  await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
  await expect(page.getByRole('heading', {name})).toBeVisible();
  await Promise.all(initialMembers.map(waitRead));
  await waitCompanionRequests();
  const roomUrl = page.url();
  const returnToDiscovery = async () => {
    const categories = waitCategories();
    if (['mobile-chromium','iphone-webkit'].includes(testInfo.project.name)) await page.getByRole('button', {name:'Назад к пространствам'}).click();
    else await page.locator('a[href="/"]:visible').first().click();
    await expect(page).toHaveURL(/\/$/);
    await waitRead(categories);
    await waitCompanionRequests();
  };
  const abortCount = () => page.evaluate(() => Number(sessionStorage.getItem('discovery-test-aborts') || 0));
  let pending = null, failNext = false;
  const unloadCount = () => page.evaluate(() => window.__discoveryTestUnloadListeners());
  await page.route('**/api/appearance/v1/spaces/batch', async route => {
    if (failNext) {
      failNext = false;
      return route.fulfill({status:503, json:{detail:'Synthetic unavailable appearance'}});
    }
    const response = await route.fetch();
    const gate = pending;
    const held = gate && !gate.arrived;
    if (held) { gate.request = route.request(); gate.arrived = true; gate.resolve(response.status()); await gate.release; }
    try { await route.fulfill({response}); } catch (error) { if (!held) throw error; }
    finally { if (held) gate.settled(); }
  });
  const holdNext = () => {
    let resolve, release, settled;
    const ready = new Promise(done => { resolve = done; });
    const released = new Promise(done => { release = done; });
    const finished = new Promise(done => { settled = done; });
    const gate = {resolve, release:released, arrived:false, settled};
    pending = gate;
    return {ready, cancellation:() => failedRequests.get(gate.request), release:() => {pending = null; release(); return gate.arrived ? finished : Promise.resolve();}};
  };
  let gate = holdNext();
  try {
    await returnToDiscovery(); expect(await gate.ready).toBe(200);
    const before = await abortCount(); await page.reload();
    await expect(page.getByRole('heading', {name:'Найдите место, куда хочется вернуться'})).toBeVisible();
    await expect(page.getByRole('heading', {name})).toBeVisible();
    const after = await abortCount();
    // Firefox can abort the held XHR natively before document-exit JS runs.
    // Require that exact request's native cancellation, never any other error.
    // WebKit/Chromium still require explicit abort; SPA logout does in every engine.
    if (testInfo.project.name === 'firefox' && after === before) {
      await expect.poll(gate.cancellation).toBe('NS_BINDING_ABORTED');
      console.log('DISCOVERY_FIREFOX_NATIVE_RELOAD_ABORT');
    } else {
      expect(after).toBeGreaterThan(before);
    }
    expect(pageErrors).toEqual([]);
    expect(discoveryErrors).toEqual([]);
    await expect.poll(unloadCount).toBe(baselineUnload);
    await waitCompanionRequests();
  } finally { await gate.release(); }
  // Navigate away from the completed view and revisit through real history.
  // Where supported the page may be restored from BFCache; otherwise it boots fresh.
  const revisitMembers = waitRoomMembers();
  await page.goto(roomUrl); await expect(page.getByRole('heading', {name})).toBeVisible();
  await Promise.all(revisitMembers.map(waitRead));
  await waitCompanionRequests();
  await page.goBack();
  await expect(page.getByRole('heading', {name:'Найдите место, куда хочется вернуться'})).toBeVisible();
  await expect(page.getByRole('heading', {name})).toBeVisible();
  await expect.poll(unloadCount).toBe(baselineUnload);
  await waitCompanionRequests();
  console.log('DISCOVERY_HISTORY_RESTORED', await page.evaluate(() => sessionStorage.getItem('discovery-test-restored') === 'true'));
  gate = holdNext();
  try {
    // Fresh document starts the next real discovery batch. Only appearance
    // is held; incidental category/member reads must not race document exit.
    const logoutCategories = waitCategories();
    await page.reload();
    await waitRead(logoutCategories);
    expect(await gate.ready).toBe(200);
    await waitCompanionRequests();
    const before = await abortCount(), refreshBefore = refreshRequests;
    expect(await unloadCount()).toBe(baselineUnload + 1); await logout(page);
    await expect.poll(abortCount).toBeGreaterThan(before);
    expect((await context.cookies()).some(item => item.name === 'refresh_token')).toBe(false);
    await assertNoPersistedBearer(page);
    await gate.release();
    expect(refreshRequests).toBe(refreshBefore);
    await expect.poll(unloadCount).toBe(baselineUnload);
  } finally { await gate.release(); }
  await expect(page).toHaveURL(/\/login$/);
  expect(discoveryErrors).toEqual([]); expect(pageErrors).toEqual([]);
  // A real failure on the current view must still be reported and fall back
  // to the existing neutral styling, not be treated as cancellation.
  failNext = true;
  await page.getByLabel('Логин или email').fill(handle);
  await page.getByLabel('Пароль').fill(PASSWORD);
  await page.getByRole('button', {name:'Войти'}).click();
  await expect(page.getByRole('heading', {name})).toBeVisible();
  expect(discoveryErrors).toHaveLength(1);
  await expect.poll(unloadCount).toBe(baselineUnload);
  expect(pageErrors).toEqual([]);
});

// Layout-only regression. The full journey above still authenticates against
// PostgreSQL; here a controlled failing login proves a real tap reached its
// submit handler without dismissing or bypassing the installation promotion.
test('iPhone installation guidance never covers guest form controls', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'iphone-webkit', 'iPhone install guidance regression');
  const prompt = page.getByRole('region', { name: 'PubChat можно установить' });
  await page.route('**/api/csrf/get', route => route.fulfill({ json: { csrf_token: 'layout-test-proof' } }));
  await page.route('**/api/identity/v2/login', route => route.fulfill({
    status: 401, json: { detail: 'Synthetic layout test login rejected' },
  }));
  for (const [width, height] of [[320, 568], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/login');
    await expect(prompt).toBeVisible();
    await prompt.getByRole('button', { name: 'Как установить' }).tap();
    await expect(prompt.getByRole('status')).toBeVisible();
    const card = page.locator('.auth-card');
    const layout = await page.evaluate(() => {
      const form = document.querySelector('.auth-card').getBoundingClientRect();
      const offer = document.querySelector('.install-prompt').getBoundingClientRect();
      return { formBottom: form.bottom, promptTop: offer.top };
    });
    expect(layout.promptTop).toBeGreaterThanOrEqual(layout.formBottom - 1);
    await card.getByLabel('Логин или email').fill('pwsynthetic');
    await card.getByLabel('Пароль').fill(PASSWORD);
    const submission = page.waitForRequest(request =>
      request.url().endsWith('/api/identity/v2/login') && request.method() === 'POST');
    await card.getByRole('button', { name: 'Войти', exact: true }).tap({ timeout: 5000 });
    await submission;
    await expect(prompt).toBeVisible();
    await expect(card.getByRole('alert')).toBeVisible();
  }
});
