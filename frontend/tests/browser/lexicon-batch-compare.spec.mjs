import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('admin aggregate compare uses only explicit synthetic examples and discards stale results', async ({ context, page }) => {
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
  });
  const calls = [];
  let delayed = null, staleRevision = false;
  const policy = { active_revision: 4, mode: 'off', enforced: false, active_rules: [], revisions: [] };
  const response = {
    active_revision: 4, active_mode: 'off', surface: 'space_chat', enforced: false,
    total: 2, labeled: 2, changed: 1, unchanged: 1,
    active: { matched: 0, display_changed: 0, would_block: 0, false_positive: 0, false_negative: 1 },
    draft: { matched: 1, display_changed: 1, would_block: 0, false_positive: 0, false_negative: 0 },
  };
  // No moderation request reaches the server: test-only fixture responses.
  await context.route(url => url.pathname.includes('/trust-safety/v1/'), async route => {
    const path = new URL(route.request().url()).pathname.split('/trust-safety/v1/')[1];
    const method = route.request().method();
    calls.push({ path, method, body: method === 'POST' ? route.request().postDataJSON() : null });
    let payload, status = 200;
    if (path === 'lexicon') payload = { policy };
    else if (path === 'lexicon/compare-batch') {
      if (delayed) await delayed.promise;
      if (staleRevision) { status = 409; payload = { detail: { error_type: 'lexicon_active_revision_changed' } }; }
      else payload = { status: 'ok', comparison: response };
    } else if (path === 'queue') payload = { reports: [], pagination: { total: 0 } };
    else if (path === 'restriction-appeals') payload = { appeals: [] };
    else if (path === 'abuse-signals') payload = { signals: [] };
    else if (path === 'metrics') payload = { metrics: null };
    else if (path === 'restriction-capabilities') payload = { capabilities: [] };
    else if (path === 'ai-assessment/config') payload = { ai: { enabled: false, provider: 'disabled' } };
    else { status = 403; payload = { detail: 'fixture only' }; }
    await route.fulfill({ status, json: payload });
  });
  await page.goto('/registration');
  const handle = 'pwbatch' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await page.getByLabel('Как вас называть?').fill('Batch comparison fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page).toHaveURL(/\/$/);
  // Local synthetic view role only. Every moderation endpoint is mocked above.
  await page.evaluate(async () => {
    const { $store, $router } = document.querySelector('#app').__vue_app__.config.globalProperties;
    $store.commit('setUser', { ...$store.getters.getUser, global_role: 'admin' });
    await $router.push('/trust-safety');
  });
  await expect(page).toHaveURL(/\/trust-safety$/);
  await page.getByRole('button', { name: 'Управлять правилами' }).click();
  const panel = page.getByRole('region', { name: 'Сравнение на тестовых примерах' });
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('без настоящих сообщений и персональных данных');
  const compare = panel.getByRole('button', { name: 'Сравнить активные правила и черновик' });
  await expect(compare).toBeDisabled();
  await panel.getByLabel('Тестовый пример 1').fill('альфа');
  await panel.getByLabel('Ожидание 1').selectOption('match');
  await panel.getByRole('button', { name: 'Добавить пример' }).click();
  await panel.getByLabel('Тестовый пример 2').fill('бета');
  await panel.getByLabel('Ожидание 2').selectOption('no_match');
  await page.getByRole('button', { name: 'Добавить правило' }).click();
  await page.getByLabel('Слово / фраза / основа').fill('альфа');
  await compare.click();
  const result = panel.getByRole('status');
  await expect(result).toContainText('Изменилось воздействие: 1 из 2');
  await expect(result.getByRole('row', { name: /Ложное совпадение/ }).getByRole('cell')).toHaveText(['0', '0']);
  const post = calls.find(call => call.path === 'lexicon/compare-batch');
  expect(post.body.expected_active_revision).toBe(4);
  expect(post.body.surface).toBe('space_chat');
  expect(post.body.samples).toEqual([{ text: 'альфа', expected: 'match' }, { text: 'бета', expected: 'no_match' }]);
  expect(post.body.rules).toHaveLength(1);
  expect(post.body.rules[0].term).toBe('альфа');
  await expect(result).not.toContainText('альфа');
  await expect(result).not.toContainText('бета');

  // Changing a sample while a request is in flight must not render old counts.
  let release;
  delayed = { promise: new Promise(resolve => { release = resolve; }) };
  await compare.click();
  await expect.poll(() => calls.filter(call => call.path === 'lexicon/compare-batch').length).toBe(2);
  await panel.getByLabel('Тестовый пример 2').fill('гамма');
  release();
  delayed = null;
  await expect(compare).toBeEnabled();
  await expect(result).toHaveCount(0);

  staleRevision = true;
  await compare.click();
  await expect(panel.getByRole('alert')).toContainText('Активная ревизия изменилась');
  await expect(result).toHaveCount(0);
  expect(calls.filter(call => call.method === 'POST').map(call => call.path)).toEqual([
    'lexicon/compare-batch', 'lexicon/compare-batch', 'lexicon/compare-batch',
  ]);
});
