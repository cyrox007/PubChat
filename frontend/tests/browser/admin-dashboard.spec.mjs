import { expect, test } from '@playwright/test';

test('dashboard distinguishes account totals and process-local presence, renders actual room count', async ({ page }) => {
  await page.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
  });
  const stats = {
    total_users: 18, new_today: 1, total_accounts: 23, new_accounts_today: 4, active_rooms: 7,
    online_users: 2, online_scope: 'current_process', popular_rooms_scope: 'current_process',
    gender_data: [{gender: 'unknown', count: 2}],
    geo_data: [{country: 'Test country', city: 'Test city', count: 3}],
    activity_data: [{hour: 11, count: 2}],
    devices_data: {browsers: [{name: 'Test browser', count: 1}], os: [], device_types: [], brands: [], active_now: 2},
    popular_rooms: [{id: 42, name: 'Test Space', active_users: 3, messages_last_week: 9, popularity_score: 1}],
    recent_users: [{id: 9, username: 'test-legacy-profile', created_at: '2026-12-30T12:00:00Z'}],
  };
  let legacyResponse = false;
  await page.route('**/api/admin/dashboard/stats', route => route.fulfill({ json: {status: 'ok', stats: legacyResponse
    ? {...stats, total_accounts: null, online_scope: undefined, popular_rooms_scope: undefined}
    : stats} }));
  await page.goto('/registration');
  const handle = 'pwdash' + Date.now().toString(36);
  await page.getByLabel('Как вас называть?').fill('Dashboard test fixture');
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button', { name: 'Продолжить' }).click();
  await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button', { name: 'Войти в PubChat' }).click();
  await expect(page).toHaveURL(/\/$/);
  // Only UI is mocked. Actual API RBAC is checked against PostgreSQL.
  await page.evaluate(async () => {
    const app = document.querySelector('#app').__vue_app__;
    const store = app.config.globalProperties.$store;
    store.commit('setUser', { ...store.getters.getUser, global_role: 'admin' });
    await app.config.globalProperties.$router.push({ name: 'AdminDashboardHome' });
  });
  await expect(page.getByRole('heading', { name: 'Административная консоль' })).toBeVisible();
  const card = text => page.locator('.stat-card').filter({ has: page.getByRole('heading', { name: text, exact: true }) });
  await expect(card('Всего аккаунтов')).toContainText('23');
  await expect(card('Онлайн (этот процесс)')).toContainText('2');
  await expect(card('Новых аккаунтов сегодня (UTC)')).toContainText('4');
  await expect(page.getByRole('row', {name: 'Test Space 3'})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Пол (исторические профили)'})).toBeVisible();
  await expect(page.getByText('Неистёкших записей:')).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Последние исторические профили'})).toBeVisible();
  await expect(page.getByRole('row', {name: /test-legacy-profile/})).toBeVisible();
  // Never label an older/unspecified response as global or process-local.
  legacyResponse = true;
  await page.getByRole('button', {name: 'Обновить статистику'}).click();
  await expect(card('Всего аккаунтов')).toContainText('—');
  await expect(card('Онлайн (этот процесс)')).toContainText('—');
  await expect(page.getByRole('row', {name: 'Test Space 3'})).toHaveCount(0);
  await expect(page.getByText('Область статистики комнат неизвестна.')).toBeVisible();
});
