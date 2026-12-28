import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('moderation view discards delayed evidence and actions from previous or lost case', async ({ page, context }) => {
  await context.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
  });
  const timestamp = new Date().toISOString();
  let reports = [];
  let delayedEvidence = null, delayedDecision = null, delayedRelease = null;
  const calls = [];
  const deferred = () => {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
  };
  // Only test-local responses; no moderation HTTP request may reach the backend.
  await context.route(url => url.pathname.includes('/trust-safety/v1/'), async route => {
    const path = new URL(route.request().url()).pathname.split('/trust-safety/v1/')[1];
    const method = route.request().method();
    calls.push({ path, method });
    let payload = {};
    let status = 200;
    if (path === 'queue') payload = { reports, pagination: { total: reports.length } };
    else if (path === 'restriction-appeals') payload = { appeals: [] };
    else if (path === 'abuse-signals') payload = { signals: [] };
    else if (path === 'restriction-capabilities') payload = { capabilities: ['messenger.send'] };
    else if (path === 'restrictions') payload = { restrictions: [] };
    else if (path === 'metrics') payload = { metrics: null };
    else if (path === 'ai-assessment/config') payload = { ai: { enabled: false, provider: 'disabled', schema_version: 'v1' } };
    else if (path.endsWith('/audit')) payload = { events: [] };
    else if (path.endsWith('/ai-assessments')) payload = { assessments: [] };
    else if (path.endsWith('/media-records')) payload = { media_records: [] };
    else if (path.endsWith('/evidence')) {
      const uid = path.split('/')[1];
      if (delayedEvidence?.uid === uid) { const barrier = delayedEvidence; await barrier.promise; }
      payload = { evidence: { source_type: 'space_message', available: true, context_policy: 'reported_message_only', message: { content: 'Evidence ' + uid, content_type: 'text', created_at: timestamp, media_metadata: {} } } };
    } else if (method === 'POST' && path.endsWith('/release')) {
      const uid = path.split('/')[1];
      if (delayedRelease?.uid === uid) { const barrier = delayedRelease; await barrier.promise; }
      const updated = { ...reports.find(item => item.uid === uid), status: 'triage', assigned_to_account_uid: null };
      reports = reports.map(item => item.uid === uid ? updated : item);
      payload = { report: updated };
    } else if (method === 'PATCH' && path.startsWith('reports/')) {
      const uid = path.split('/')[1];
      if (delayedDecision?.uid === uid) { const barrier = delayedDecision; await barrier.promise; }
      const updated = { ...reports.find(item => item.uid === uid), status: 'resolved', assigned_to_account_uid: null };
      reports = reports.filter(item => item.uid !== uid);
      payload = { report: updated };
    } else { status = 403; payload = { detail: { error_type: 'fixture_not_available' } }; }
    await route.fulfill({ status, json: payload });
  });
  await page.goto('/registration');
  const handle = 'pwcase' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await page.getByLabel('Как вас называть?').fill('Case fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page).toHaveURL(/\/$/);
  const moderatorUid = await page.evaluate(() => {
    const store = document.querySelector('#app').__vue_app__.config.globalProperties.$store;
    return store.getters.getAccount.uid;
  });
  reports = ['case-A', 'case-B', 'case-C'].map((uid, index) => ({
    uid, source_type: 'space_message', category: index ? 'privacy' : 'spam',
    priority: 'normal', status: 'in_review', assigned_to_account_uid: moderatorUid,
    description: 'Report ' + uid, created_at: timestamp, updated_at: timestamp,
    target: { account_uid: 'target-' + uid, display_name: uid },
  }));
  // Synthetic view permission in the test fixture only, all case API traffic is mocked above.
  await page.evaluate(async () => {
    const { $store, $router } = document.querySelector('#app').__vue_app__.config.globalProperties;
    $store.commit('setUser', { ...$store.getters.getUser, global_role: 'moderator' });
    await $router.push('/trust-safety');
  });
  await expect(page).toHaveURL(/\/trust-safety$/);
  const card = uid => page.locator('.report-card').filter({ hasText: uid });
  const panel = page.locator('.review-panel');
  const show = panel.getByRole('button', { name: 'Показать evidence' });

  delayedEvidence = { uid: 'case-A', ...deferred() };
  await card('case-A').click();
  await show.click();
  await expect.poll(() => calls.some(call => call.path === 'reports/case-A/evidence')).toBe(true);
  await card('case-B').click();
  await expect(panel).toContainText('Report case-B');
  delayedEvidence.release();
  await expect(show).toBeEnabled();
  await expect(panel).not.toContainText('Evidence case-A');
  await show.click();
  await expect(panel).toContainText('Evidence case-B');

  // Losing the claim while an authorized read is in flight must hide all case details.
  delayedEvidence = { uid: 'case-B', ...deferred() };
  const bReads = calls.filter(call => call.path === 'reports/case-B/evidence').length;
  await show.click();
  await expect.poll(() => calls.filter(call => call.path === 'reports/case-B/evidence').length).toBe(bReads + 1);
  reports = reports.map(item => item.uid === 'case-B' ? { ...item, assigned_to_account_uid: 'other-moderator' } : item);
  await page.locator('.filters').getByRole('button', { name: 'Обновить' }).click();
  await expect(show).toHaveCount(0);
  await expect(panel.locator('.evidence')).toHaveCount(0);
  delayedEvidence.release();
  await expect(panel.locator('.evidence')).toHaveCount(0);

  // The completed decision belongs to the selected case at submit, never the next case.
  await card('case-A').click();
  delayedDecision = { uid: 'case-A', ...deferred() };
  await panel.locator('form.decision').getByLabel('Пояснение пользователю').fill('Synthetic decision');
  const save = panel.getByRole('button', { name: 'Сохранить решение' });
  await expect(save).toBeEnabled();
  await save.click();
  await expect.poll(() => calls.some(call => call.path === 'reports/case-A' && call.method === 'PATCH')).toBe(true);
  await card('case-B').click();
  delayedDecision.release();
  await expect(card('case-A')).toHaveCount(0);
  await expect(panel).toContainText('Report case-B');
  await expect(panel).not.toContainText('Synthetic decision');
  expect(calls.filter(call => call.method === 'PATCH')).toEqual([{ path: 'reports/case-A', method: 'PATCH' }]);

  await card('case-C').click();
  await show.click();
  await expect(panel).toContainText('Evidence case-C');
  delayedRelease = { uid: 'case-C', ...deferred() };
  await panel.getByRole('button', { name: 'Освободить' }).click();
  await expect.poll(() => calls.some(call => call.path === 'reports/case-C/release')).toBe(true);
  await expect(panel.locator('.evidence')).toHaveCount(0);
  await expect(show).toHaveCount(0);
  await card('case-B').click();
  delayedRelease.release();
  await expect(card('case-C')).toContainText('Новая');
  await expect(panel).toContainText('Report case-B');
  await expect(panel).not.toContainText('Evidence case-C');
});
