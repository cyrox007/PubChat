import { devices, expect, test } from '@playwright/test';
import { createServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';

test('installed-app guidance and bounded real chat views preserve the latest messages', async ({ browser }, testInfo) => {
  test.skip(!['webkit', 'mobile-chromium', 'iphone-webkit'].includes(testInfo.project.name), 'Mobile browser engines');
  const context = await browser.newContext({
    ...devices[testInfo.project.name !== 'mobile-chromium' ? 'iPhone 13' : 'Pixel 5'],
    baseURL: process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.setDefaultNavigationTimeout(15_000);
  try {
    await page.goto('/registration');
    if (testInfo.project.name !== 'mobile-chromium') {
      await page.getByRole('button', { name: 'Как установить' }).click();
      await expect(page.getByText('В Safari нажмите «Поделиться» → «На экран Домой» → «Добавить».')).toBeVisible();
      await page.getByRole('button', { name: 'Не сейчас' }).click();
      await page.reload();
      await expect(page.locator('.install-prompt')).toHaveCount(0);
    }
    const handle = 'pwpwa' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await page.getByLabel('Как вас называть?').fill('PWA browser fixture');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button', { name: 'Продолжить' }).click();
    await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button', { name: 'Войти в PubChat' }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button', { name: 'Создать пространство' }).first().click();
    await page.getByLabel('Название').fill('PWA viewport fixture ' + handle);
    await page.getByRole('dialog', { name: 'Создать пространство' }).getByRole('button', { name: 'Создать пространство' }).click();
    await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
    await expect(page.getByPlaceholder('Сообщение', { exact: true })).toBeEnabled();

    // Inject only synthetic message state into the real mounted Vue views.
    // The test uses no production data, no actual delivery or message writes.
    const addRows = async (surface, start, count) => page.evaluate(({surface,start,count}) => {
      const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      if (surface === 'dm') store.commit('messenger/SET_ACTIVE_DIALOG', 'fixture-peer');
      for (let n=start; n<start+count; n++) {
        const message = {
          frontId: surface + '-fixture-' + n, content: 'Проверка сообщения ' + n + ' — ' + 'текст '.repeat(18),
          content_type: 'text', status: 'sent', isCurrentUser: true, is_read: true,
          sender: { uid: store.getters.getUser.uid, name: 'PWA fixture' },
          created_at: new Date(1700000000000 + n * 1000).toISOString(),
        };
        if (surface === 'dm') store.commit('messenger/ADD_MESSAGE', { userId: 'fixture-peer', message });
        else store.commit('chat/addMessage', message);
      }
    }, {surface,start,count});
    const exercise = async (surface, streamSelector) => {
      const stream = page.locator(streamSelector);
      await addRows(surface, 1, 25);
      await expect.poll(() => stream.evaluate(el => getComputedStyle(el).scrollBehavior)).toBe('auto');
      await expect(stream.locator('.message')).toHaveCount(25);
      const distance = () => stream.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
      await expect.poll(distance).toBeLessThanOrEqual(64);
      for (const width of [320,344,390,430]) {
        await page.setViewportSize({ width, height: 760 });
        await expect.poll(distance).toBeLessThanOrEqual(64);
        const box = await page.evaluate(() => ({
          document: document.documentElement.scrollHeight,
          height: innerHeight,
          composer: document.querySelector('.composer').getBoundingClientRect().bottom,
          nav: getComputedStyle(document.querySelector('.mobile-nav')).display,
          topbarHidden: getComputedStyle(document.querySelector('.app-topbar')).display,
          width: document.documentElement.scrollWidth, viewportWidth: innerWidth,
          topbar: document.querySelector('.app-topbar').getBoundingClientRect().top,
          routeMoved: (() => { const transform = getComputedStyle(document.querySelector('.route-view-frame')).transform; return transform !== 'none' && !new DOMMatrix(transform).isIdentity; })(),
        }));
        expect(box.document).toBeLessThanOrEqual(box.height + 2);
        expect(box.nav).toBe('none');
        expect(box.topbarHidden).toBe('none');
        expect(box.composer).toBeLessThanOrEqual(box.height + 2);
        expect(box.composer).toBeGreaterThanOrEqual(box.height - 2);
        expect(box.width).toBeLessThanOrEqual(box.viewportWidth + 1);
        expect(box.topbar).toBeGreaterThanOrEqual(-1);
        expect(box.routeMoved).toBe(false);
        await page.screenshot({timeout: 10_000, path: testInfo.outputPath(surface + '-' + width + '.png')});
      }
      // Playwright does not expose a native finger-swipe API across these
      // engines: dispatch the gesture then perform its actual DOM scrolling.
      await stream.evaluate(el => {
        el.dispatchEvent(new Event('touchmove', { bubbles: true }));
        el.scrollTop = 0;
      });
      await expect.poll(() => stream.evaluate(el => el.scrollTop)).toBeLessThanOrEqual(1);
      await expect(page.getByRole('button', {name:'К последним ↓'})).toBeVisible();
      const before = await stream.evaluate(el => el.scrollTop);
      await addRows(surface,26,1);
      await expect(page.getByRole('button', {name:'Новые сообщения ↓'})).toBeVisible();
      expect(await stream.evaluate(el => el.scrollTop)).toBeCloseTo(before, 0);
      await page.getByRole('button', {name:'Новые сообщения ↓'}).click();
      await expect.poll(distance).toBeLessThanOrEqual(64);
      await addRows(surface,27,1);
      await expect.poll(distance).toBeLessThanOrEqual(64);
      const input = page.getByPlaceholder('Сообщение', {exact:true});
      await input.focus();
      // Reduced visual viewport simulates the keyboard; not a physical iOS keyboard.
      await page.evaluate(() => {
        const vv = window.visualViewport;
        window.__viewportOriginal = Object.getOwnPropertyDescriptor(vv, 'height');
        Object.defineProperty(vv, 'height', {configurable:true, value: 430});
        vv.dispatchEvent(new Event('resize'));
      });
      await expect(page.locator('html')).toHaveClass(/pubchat-chat-keyboard/);
      await expect(page.locator('.mobile-nav')).toBeHidden();
      await expect.poll(distance).toBeLessThanOrEqual(64);
      expect(await page.locator('.composer').evaluate(el=>el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(432);
      await page.screenshot({path:testInfo.outputPath(surface+'-keyboard-simulation.png')});
      await page.evaluate(() => {
        const vv = window.visualViewport;
        if (window.__viewportOriginal) Object.defineProperty(vv,'height',window.__viewportOriginal);
        else delete vv.height;
        document.activeElement?.blur();
        vv.dispatchEvent(new Event('resize'));
      });
      await expect(page.locator('.mobile-nav')).toBeHidden();
    };
    await test.step('Space viewport, scrolling and keyboard', () => exercise('space', '.message-stream'));
    await page.getByRole('button', {name:'Назад к пространствам'}).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.mobile-nav a:visible')).toHaveCount(5);
    await page.locator('a[href="/messenger"]:visible').first().click();
    await expect(page).toHaveURL(/\/messenger$/);
    await expect(page.locator('.dm-shell')).toBeVisible();
    await test.step('Messenger viewport, scrolling and keyboard', () => exercise('dm', '.dm-stream'));
    await expect(page.locator('.dm-conversation .live-presence')).toHaveCount(0);
    await expect(page.locator('.dm-conversation__header .call-launcher button')).toHaveCount(2);
    await page.getByRole('button', {name:'Назад к разговорам'}).click();
    await expect(page.locator('.mobile-nav a:visible')).toHaveCount(5);
    await expect(page.getByRole('group', {name:'Фильтр разговоров'})).toBeVisible();
    await page.getByRole('button', {name:'Непрочитанные'}).click();
    await expect(page.getByText('Нет непрочитанных разговоров')).toBeVisible();
    await page.getByRole('button',{name:'Все',exact:true}).click();
  } catch (error) {
    // Preserve the actual failing action even if WebKit teardown stalls.
    console.error('PWA scenario failed before context disposal:', error.message);
    throw error;
  }
  // The runner owns the context on failure. Closing here would mask the
  // original assertion/action if the WebKit transport is already timing out.
  await context.close();
});

test('actual service worker offline navigation contains no private HTML', async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium', 'Browser service-worker offline acceptance');
  // Give this test a dedicated origin/proxy to the actual CI-built SPA. Drop
  // its real sockets rather than relying on page network emulation, which
  // did not affect the service worker's own navigation target in Chromium.
  const upstream = new URL(process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173');
  expect(['127.0.0.1', 'localhost']).toContain(upstream.hostname);
  expect(upstream.protocol).toBe('http:');
  let accepting = true;
  let droppedNavigation = 0;
  const proxy = createServer((incoming, outgoing) => {
    const path = new URL(incoming.url, 'http://fixture.invalid');
    if (!accepting) {
      if (path.pathname === '/messenger') droppedNavigation++;
      incoming.socket.destroy();
      return;
    }
    const relay = httpRequest({
      hostname: upstream.hostname, port: upstream.port,
      path: path.pathname + path.search, method: incoming.method,
      headers: { ...incoming.headers, host: upstream.host },
    }, result => {
      outgoing.writeHead(result.statusCode, result.headers);
      result.pipe(outgoing);
    });
    relay.on('error', () => outgoing.destroy());
    incoming.pipe(relay);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  let context;
  try {
    context = await browser.newContext({
      baseURL: 'http://127.0.0.1:' + proxy.address().port,
      serviceWorkers: 'allow',
    });
    const page = await context.newPage();
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'С возвращением' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    const cachedPaths = await page.evaluate(async () => {
      const paths = [];
      for (const name of await caches.keys()) {
        for (const request of await (await caches.open(name)).keys()) paths.push(new URL(request.url).pathname);
      }
      return paths;
    });
    expect(cachedPaths).toContain('/offline.html');
    expect(cachedPaths).not.toContain('/index.html');
    expect(cachedPaths).not.toContain('/login');
    expect(cachedPaths.every(path => path === '/offline.html' || path.startsWith('/assets/'))).toBe(true);
    accepting = false;
    const response = await page.goto('/messenger');
    expect(response.fromServiceWorker()).toBe(true);
    expect(response.status()).toBe(503);
    expect(droppedNavigation).toBeGreaterThan(0);
    await expect(page.getByRole('heading', { name: 'Нет соединения с PubChat' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Повторить' })).toBeVisible();
    expect(await page.evaluate(() => fetch('/api/identity/v2/me', { cache: 'no-store' }).then(() => false, () => true))).toBe(true);
    accepting = true;
    await page.getByRole('link', { name: 'Повторить' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.locator('.auth-screen')).toBeVisible();
  } finally {
    await context?.close();
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
});
