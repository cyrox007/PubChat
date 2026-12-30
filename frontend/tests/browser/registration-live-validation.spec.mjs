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

test('registration policy is byte-aware and temporary refusal permits only manual retry', async ({page,context},testInfo) => {
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Controlled test transport'));
  });
  let maxBytes=72;
  let submissions=0;
  await context.route(url=>url.pathname.endsWith('/service/version'), route=>route.fulfill({json:{status:'ok',registration_policy:{max_characters:128,max_utf8_bytes:maxBytes}}}));
  await context.route(url=>url.pathname.endsWith('/identity/v2/handle-availability'), route=>route.fulfill({json:{available:true}}));
  await context.route(url=>url.pathname.endsWith('/identity/v2/register'), async route=>{
    submissions++;
    const data=route.request().postDataJSON();
    expect(data.password).toBe('😀'.repeat(128));
    if(submissions===1) await route.fulfill({status:422,json:{detail:{error_type:'password_policy_temporarily_unavailable'}}});
    else if(submissions===2) await route.fulfill({status:503,headers:{'Retry-After':'2'},json:{detail:{error_type:'identity_busy'}}});
    else await route.fulfill({status:409,json:{detail:{error_type:'registration_conflict'}}});
  });
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('Проверка лимита');
  await page.getByLabel('Уникальный адрес').fill('policy'+testInfo.project.name.replace(/[^a-z]/g,'').slice(0,8));
  await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible();
  await page.getByRole('button',{name:'Продолжить'}).click();
  const pass=page.getByLabel('Пароль',{exact:true}), confirmation=page.getByLabel('Повторите пароль');
  const submit=page.getByRole('button',{name:'Войти в PubChat'});
  await pass.fill('я'.repeat(37));
  await confirmation.fill('я'.repeat(37));
  await expect(page.getByText(/Сейчас 74 байт/)).toBeVisible();
  await expect(submit).toBeDisabled();
  await pass.fill('😀'.repeat(19));
  await confirmation.fill('😀'.repeat(19));
  await expect(page.getByText(/Сейчас 76 байт/)).toBeVisible();
  await expect(submit).toBeDisabled();
  expect(submissions).toBe(0);
  maxBytes=null;
  await page.getByRole('button',{name:'Обновить требования сервера'}).click();
  await pass.fill('😀'.repeat(128));
  await confirmation.fill('😀'.repeat(128));
  await expect(pass).toHaveValue('😀'.repeat(128));
  await expect(confirmation).toHaveValue('😀'.repeat(128));
  await expect(page.getByText('От 8 до 128 символов. Оценка надёжности приблизительная.')).toBeVisible();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('72 байтами UTF-8');
  await expect(pass).toHaveValue('😀'.repeat(128));
  await expect(confirmation).toHaveValue('😀'.repeat(128));
  await expect(submit).toBeDisabled();
  await page.getByRole('button',{name:'Обновить требования сервера'}).click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('button',{name:/Повторить через/})).toBeDisabled();
  await expect(pass).toHaveValue('😀'.repeat(128));
  await expect(confirmation).toHaveValue('😀'.repeat(128));
  await expect(submit).toBeEnabled({timeout:5000});
  expect(submissions).toBe(2);
  await submit.click();
  await expect(page.getByRole('alert').filter({hasText:'Не удалось создать аккаунт'})).toBeVisible();
  expect(submissions).toBe(3);
});

test('login Retry-After retains credentials and never retries automatically', async ({page,context}) => {
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Controlled test transport'));
  });
  let calls=0;
  await context.route(url=>url.pathname.endsWith('/identity/v2/login'), async route=>{
    calls++;
    expect(route.request().postDataJSON()).toEqual({identifier:'user',password:'manual-password'});
    await route.fulfill({status:calls===1?503:401,headers:{'Retry-After':'2'},json:{detail:{error_type:calls===1?'identity_busy':'invalid_credentials'}}});
  });
  await page.goto('/login');
  await page.getByLabel('Логин или email').fill('user');
  const password=page.locator('input[autocomplete="current-password"]');
  await password.fill('manual-password');
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('button',{name:/Повторить через/})).toBeDisabled();
  await expect(password).toHaveValue('manual-password');
  await page.evaluate(() => { window.__r25OriginalNow=Date.now; Date.now=()=>window.__r25OriginalNow()+864000000; });
  await expect(page.getByRole('button',{name:/Повторить через/})).toBeDisabled();
  await page.evaluate(() => { Date.now=window.__r25OriginalNow; delete window.__r25OriginalNow; });
  await expect(page.getByLabel('Логин или email')).toHaveValue('user');
  await expect(page.getByRole('button',{name:'Войти',exact:true})).toBeEnabled({timeout:5000});
  expect(calls).toBe(1);
  await page.getByRole('button',{name:'Войти',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('Проверьте логин и пароль');
  expect(calls).toBe(2);
});


test('late policy response cannot override authoritative 422', async ({page,context},testInfo) => {
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Controlled test transport'));
  });
  let release, entered=false, finished=false, posts=0;
  const wait = new Promise(resolve=>{ release=resolve; });
  await context.route(url=>url.pathname.endsWith('/service/version'), async route=>{
    entered=true;
    await wait;
    try { await route.fulfill({json:{registration_policy:{max_characters:128,max_utf8_bytes:null}}}); }
    catch {} finally { finished=true; }
  });
  await context.route(url=>url.pathname.endsWith('/identity/v2/handle-availability'), route=>route.fulfill({json:{available:true}}));
  await context.route(url=>url.pathname.endsWith('/identity/v2/register'), async route=>{
    posts++;
    expect(route.request().postDataJSON().password).toBe('😀'.repeat(19));
    await route.fulfill({status:422,json:{detail:{error_type:'password_policy_temporarily_unavailable'}}});
  });
  try {
    await page.goto('/registration');
    await expect.poll(()=>entered).toBe(true);
    await page.getByLabel('Как вас называть?').fill('R25');
    await page.getByLabel('Уникальный адрес').fill('latepolicy'+testInfo.project.name.replace(/[^a-z]/g,'').slice(0,7));
    await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible();
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('😀'.repeat(19));
    await page.getByLabel('Повторите пароль').fill('😀'.repeat(19));
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page.getByRole('alert')).toContainText('72 байтами UTF-8');
  } finally { release(); }
  await expect.poll(()=>finished).toBe(true);
  await expect(page.getByText(/Сейчас 76 байт/)).toBeVisible();
  await expect(page.getByRole('button',{name:'Войти в PubChat'})).toBeDisabled();
  expect(posts).toBe(1);
});

for (const from of ['login','registration']) {
  test(`held 429 after leaving ${from} updates the active auth form and never resubmits`, async ({page,context}) => {
    await context.addInitScript(() => {
      if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Controlled test transport'));
    });
    const to = from==='login'?'registration':'login';
    const calls = { login:0, registration:0 };
    let release, entered=false;
    const wait = new Promise(resolve => { release=resolve; });
    await context.route(url=>url.pathname.endsWith('/service/version'), route=>route.fulfill({json:{registration_policy:{max_characters:128,max_utf8_bytes:72}}}));
    await context.route(url=>url.pathname.endsWith('/identity/v2/handle-availability'), route=>route.fulfill({json:{available:true}}));
    for (const [view,endpoint] of [['login','login'],['registration','register']]) {
      await context.route(url=>url.pathname.endsWith(`/identity/v2/${endpoint}`),async route=>{
        calls[view]++;
        if(view===from){
          entered=true;
          await wait;
          await route.fulfill({status:429,headers:{'Retry-After':'3'},json:{detail:{error_type:'rate_limited'}}});
        }else{
          expect(route.request().postDataJSON().password).toBe('BrowserGate-2026!');
          await route.fulfill({status:view==='login'?401:409,json:{detail:{error_type:view==='login'?'invalid_credentials':'registration_conflict'}}});
        }
      });
    }
    const fill = async view => {
      if(view==='login'){
        await page.getByLabel('Логин или email').fill('route-fixture');
        await page.locator('input[autocomplete="current-password"]').fill('BrowserGate-2026!');
      }else{
        await page.getByLabel('Как вас называть?').fill('Route fixture');
        await page.getByLabel('Уникальный адрес').fill('routefixture');
        await expect(page.getByText('✓ Username предварительно свободен')).toBeVisible();
        await page.getByRole('button',{name:'Продолжить'}).click();
        await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
        await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
      }
    };
    const button = view=>page.getByRole('button',{name:view==='login'?'Войти':'Войти в PubChat',exact:true});
    try {
      await page.goto(`/${from}`);
      await fill(from);
      await button(from).click();
      await expect.poll(()=>entered).toBe(true);
      const leavingForm=page.getByLabel(from==='login'?'С возвращением':'Создайте свой образ',{exact:true});
      await leavingForm.getByRole('link',{name:from==='login'?'Создать образ':'Войти',exact:true}).click();
      await expect(page).toHaveURL(new RegExp(`/${to}$`));
      await fill(to);
      await expect(button(to)).toBeEnabled();
    } finally { release(); }
    await expect(page.getByRole('button',{name:/Повторить через/})).toBeDisabled();
    const activePassword=to==='login'?page.locator('input[autocomplete="current-password"]'):page.getByLabel('Пароль',{exact:true});
    await expect(activePassword).toHaveValue('BrowserGate-2026!');
    await expect(button(to)).toBeEnabled({timeout:6000});
    expect(calls[from]).toBe(1);
    expect(calls[to]).toBe(0);
    await button(to).click();
    await expect(page.getByRole('alert')).toContainText(to==='login'?'Проверьте логин и пароль':'Не удалось создать аккаунт');
    expect(calls[from]).toBe(1);
    expect(calls[to]).toBe(1);
  });
}


});
