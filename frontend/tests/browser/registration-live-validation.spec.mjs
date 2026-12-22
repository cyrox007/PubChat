import { expect, test, request } from '@playwright/test';

/**
 * Real-browser regression for the two registration issues reported on 24 Oct:
 * - username availability never resolves
 * - all ordinary email addresses appear invalid
 * Browser CI starts the actual Identity v2 backend and SPA behind /api.
 */
test('registration confirms username and accepts normal optional email', async ({ page }, testInfo) => {
  const runtimeErrors = [];
  const emailPreflightRequests = [];
  page.on('request', req => {
    if (/email-availability|users\/check-email/.test(req.url())) emailPreflightRequests.push(req.url());
  });
  page.on('pageerror', (error) => runtimeErrors.push(String(error)));

  const handle = (`qaweb${testInfo.project.name.replace(/[^a-z0-9]/gi, '').slice(0, 8)}${Date.now().toString(36)}`)
    .toLowerCase().slice(0, 32);

  // Seed a genuinely occupied email in an isolated API cookie jar. The
  // registration page remains unauthenticated while the backend stores the
  // credential and enforces its unique constraint.
  const api = await request.newContext({
    baseURL: process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173',
  });
  const csrfResponse = await api.get('/api/csrf/get');
  expect(csrfResponse.ok()).toBeTruthy();
  const { csrf_token: csrfToken } = await csrfResponse.json();
  const occupiedEmail = `occupied-${handle}@example.com`;
  const occupied = await api.post('/api/identity/v2/register', {
    headers: { 'X-CSRF-Token': csrfToken },
    data: { handle: (`used${handle}`).slice(0, 32),
      display_name: 'Occupied email fixture',
      password: 'BrowserGate-2026!', email: occupiedEmail, social_intent: 'open' },
  });
  expect(occupied.status(), await occupied.text()).toBe(201);
  await api.dispose();

  await page.goto('/registration');
  await expect(page.getByRole('heading', { name: 'Создайте свой образ' })).toBeVisible();
  await page.getByLabel('Как вас называть?').fill('Регрессия формы');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible({ timeout: 15000 });

  await page.getByRole('button', { name: 'Продолжить' }).click();
  await expect(page.getByLabel('Пароль', { exact: true })).toBeVisible();
  await page.getByLabel('Пароль', { exact: true }).fill('StrongExample2026!');
  await expect(page.getByRole('progressbar', { name: 'Надёжность пароля' })).toHaveAttribute('aria-valuenow', '4');
  await page.getByLabel('Повторите пароль').fill('NotMatching2026!');
  await expect(page.getByText('Пароли не совпадают')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти в PubChat' })).toBeDisabled();
  await page.getByLabel('Повторите пароль').fill('StrongExample2026!');

  const email = page.locator('input[type="email"]');
  const uniqueEmail = `${handle}@example.com`;
  await email.fill(uniqueEmail);
  await expect(page.getByText('Формат email корректен.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти в PubChat' })).toBeEnabled();

  await email.fill('not-an-email');
  await expect(page.getByText('Проверьте формат email.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти в PubChat' })).toBeDisabled();

  // Existing and new email addresses must have indistinguishable preflight UI.
  await email.fill(occupiedEmail);
  await expect(page.getByText('Формат email корректен.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти в PubChat' })).toBeEnabled();
  await page.waitForTimeout(800);
  expect(emailPreflightRequests).toEqual([]);
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page.getByRole('alert')).toContainText('Не удалось создать аккаунт с указанными данными');

  await email.fill('');
  await expect(page.getByText('Можно оставить пустым и добавить позже.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Войти в PubChat' })).toBeEnabled();

  expect(runtimeErrors).toEqual([]);
});

// The race test injects artificial response order, not a PWA cache scenario.
test.describe('controlled availability transport', () => {
test.use({ serviceWorkers: 'block' });

test('stale handle responses cannot override the latest value and submit remains authoritative', async ({ page, context }, testInfo) => {
  // The actual production bundle installs a service worker. WebKit can forward
  // a worker-owned fetch directly to the backend without Playwright routing,
  // so suppress registration only in this artificial transport scenario.
  // Normal registration above runs with the production worker unchanged.
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register = () => Promise.reject(new Error('Controlled test transport'));
    }
  });
  const suffix = Date.now().toString(36) + testInfo.project.name.replace(/[^a-z]/g, '').slice(0, 5);
  const old = 'old' + suffix;
  const occupied = 'dupe' + suffix;
  const api = await request.newContext({ baseURL: process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173' });
  try {
    const { csrf_token } = await (await api.get('/api/csrf/get')).json();
    const seeded = await api.post('/api/identity/v2/register', {
      headers: { 'X-CSRF-Token': csrf_token },
      data: { handle: occupied, password: 'BrowserGate-2026!', display_name:'Seed' },
    });
    expect(seeded.status()).toBe(201);
  } finally { await api.dispose(); }

  let releaseOld;
  let enteredOld = false;
  let finishedOld = false;
  const oldRelease = new Promise(resolve => { releaseOld = resolve; });
  await context.route(url => url.pathname.endsWith('/identity/v2/handle-availability'), async route => {
    const handle = new URL(route.request().url()).searchParams.get('handle');
    if (handle === old) {
      enteredOld = true;
      await oldRelease;
      try {
        await route.fulfill({ json: { available: false } });
      } catch {
        // A cancelled browser request cannot receive the stale response.
      } finally {
        finishedOld = true;
      }
    } else if (handle === occupied) {
      // Simulate an outdated successful advisory answer; submit must still reject.
      await route.fulfill({ json: { available: true } });
    } else {
      await route.fulfill({ json: {} });
    }
  });
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('Проверка гонки');
  const handle = page.getByLabel('Уникальный адрес');
  await handle.fill(old);
  try {
    await expect.poll(() => enteredOld, { message: 'Old request must enter the controlled transport' }).toBe(true);
    await handle.fill(occupied);
    await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible();
  } finally {
    releaseOld();
  }
  await expect.poll(() => finishedOld).toBe(true);
  await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible();
  await expect(page.getByText('Этот username уже занят.')).not.toBeVisible();
  await handle.fill('unknown' + suffix);
  await expect(page.getByText('Сервер вернул неожиданный ответ. Имя проверится при регистрации.')).toBeVisible();
  await handle.fill(occupied);
  await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible();
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page.getByText('Такой адрес уже занят. Попробуйте другой.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Продолжить' })).toBeDisabled();
});

});
