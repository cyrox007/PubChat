import { devices, expect, test } from '@playwright/test';

const WAIT_MS = 16000;

// Run against the CI same-origin backend, not production. The account is
// isolated to CI PostgreSQL. Mobile WebKit is Safari-like but not iOS hardware.
test('browser channel: registration -> ticket -> WSS auth -> realtime_ready -> reload', async ({
  browser,
}, testInfo) => {
  const mobileWebKit = ['webkit', 'iphone-webkit'].includes(testInfo.project.name);
  test.skip(!mobileWebKit && !['chrome', 'edge'].includes(testInfo.project.name), 'Targeted realtime contract');

  const context = await browser.newContext({
    baseURL: testInfo.project.use.baseURL,
    ...(mobileWebKit ? devices['iPhone 13'] : devices['Desktop Chrome']),
  });
  const page = await context.newPage();
  const runtimeFailures = [];
  page.on('pageerror', (error) => runtimeFailures.push(String(error)));

  // Realtime is global; its readiness is independent of the authenticated
  // landing view's discovery + optional appearances request. Finish the real
  // page data before a deliberate document reload, which otherwise aborts the
  // in-flight XHR (WebKit may report this as an access-control page error).
  const landingResponses = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path === '/api/discovery/v1/spaces' || path === '/api/appearance/v1/spaces/batch') {
      landingResponses.push(response);
    }
  });

  async function expectLandingReady(start) {
    const responseFor = (path, method) => landingResponses.slice(start).find(response => (
      new URL(response.url()).pathname === path && response.request().method() === method
    ));
    const discoveryPath = '/api/discovery/v1/spaces';
    await expect.poll(() => !!responseFor(discoveryPath, 'GET'), { timeout: WAIT_MS }).toBe(true);
    const discovery = responseFor(discoveryPath, 'GET');
    expect(discovery.status()).toBe(200);
    expect(await discovery.finished()).toBeNull();
    const { spaces } = await discovery.json();
    expect(Array.isArray(spaces)).toBe(true);
    if (spaces.length) {
      const appearancePath = '/api/appearance/v1/spaces/batch';
      await expect.poll(() => !!responseFor(appearancePath, 'POST'), { timeout: WAIT_MS }).toBe(true);
      const appearance = responseFor(appearancePath, 'POST');
      expect(appearance.status()).toBe(200);
      expect(await appearance.finished()).toBeNull();
      await expect(page.locator('.space-grid .space-card').first()).toBeVisible();
    } else {
      await expect(page.getByText('Подходящих пространств пока нет', { exact: true })).toBeVisible();
    }
    await expect(page.locator('.discovery-state--error')).toHaveCount(0);
  }

  function nextMessengerReady() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        page.off('websocket', seen);
        reject(new Error('Messenger WebSocket did not deliver realtime_ready within 16s'));
      }, WAIT_MS);
      const seen = (socket) => {
        if (!socket.url().includes('/api/ws/v2/messenger')) return;
        page.off('websocket', seen);
        let authed = false;
        socket.on('framesent', ({ payload }) => {
          // Inspect only the frame type, never the one-time ticket.
          try { if (JSON.parse(payload).type === 'auth') authed = true; } catch {}
        });
        socket.on('framereceived', ({ payload }) => {
          try {
            const frame = JSON.parse(payload);
            if (frame.type === 'realtime_ready') {
              clearTimeout(timer);
              resolve({ authed, protocol: frame.protocol, target: frame.target });
            }
          } catch {}
        });
        socket.on('close', () => {
          clearTimeout(timer);
          reject(new Error('Messenger WebSocket closed before realtime_ready'));
        });
      };
      page.on('websocket', seen);
    });
  }

  try {
    const handle = `pwrt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Mobile WebKit realtime tester');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button', { name: 'Продолжить' }).click();
    await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');

    const firstReady = nextMessengerReady();
    const firstTicket = page.waitForResponse((response) => (
      response.url().includes('/api/realtime/v2/tickets')
      && response.request().method() === 'POST'
    ));
    await page.getByRole('button', { name: 'Войти в PubChat' }).click();
    const issued = await firstTicket;
    expect(issued.status(), 'Realtime ticket must be issued by backend').toBe(201);
    expect(await firstReady).toMatchObject({
      authed: true,
      protocol: 2,
      target: 'messenger',
    });

    await expectLandingReady(0);
    const reloadLandingStart = landingResponses.length;

    // Safari reload destroys in-memory access token but preserves a same-origin
    // HttpOnly cookie. The client must refresh then issue a NEW one-time ticket.
    const reloadReady = nextMessengerReady();
    const refreshed = page.waitForResponse((response) => (
      response.url().includes('/api/identity/v2/refresh')
      && response.request().method() === 'POST'
    ));
    await page.reload();
    expect((await refreshed).status()).toBe(200);
    expect(await reloadReady).toMatchObject({
      authed: true,
      protocol: 2,
      target: 'messenger',
    });
    await expectLandingReady(reloadLandingStart);
    expect(runtimeFailures).toEqual([]);
  } finally {
    await context.close();
  }
});
