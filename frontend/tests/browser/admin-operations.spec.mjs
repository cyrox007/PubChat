import { expect, test } from '@playwright/test';

const http = {
  scope: 'current_process', uptime_seconds: 31, total_requests_since_process_start: 23,
  in_flight_requests: 1, peak_in_flight_requests: 4, healthy: true, health_evaluable: true,
  sample: { requests: 23, capacity: 2000, error_5xx_percent: 0.6, latency_ms: { p50: 3, p95: 25, p99: 36, max: 40 }, status_classes: { '2xx': 20, '4xx': 2, '5xx': 1 } },
  thresholds: { alert_5xx_percent: 5, alert_p95_ms: 2000 },
};
const postgres = {
  healthy: true, attention_reasons: [], pool: { scope: 'current_process', pool_size: 10, max_overflow: 10,
    max_connections: 20, checked_out_connections: 3, checked_in_connections: 5, current_overflow_connections: 0,
    headroom_connections: 17, utilization_percent: 0.6, near_capacity: false },
  thresholds: { alert_utilization_percent: 85, min_headroom_connections: 3 }, private_key: 'PRIVATE_FIXTURE_SECRET',
};
const redis = {
  healthy: false, attention_reasons: ['redis.pool_near_capacity', 'PRIVATE_REASON_SECRET'],
  pool: { connected: true, mode: 'direct', max_connections: 20, in_use_connections: 19, available_connections: 1,
    created_connections: 20, headroom_connections: 1, utilization_percent: 95, near_capacity: true },
  thresholds: { alert_utilization_percent: 85, min_headroom_connections: 5 },
};
const channel = (pending, due, expired, delivered, failed) => ({
  pending_count: pending, due_count: due, oldest_due_age_seconds: 12, backlog_alert_seconds: 300, backlog_stale: false,
  processing_count: 2, expired_claim_count: expired, retry_pressure_count: 1, delivered_count: delivered, failed_count: failed,
  failure_class_counts: { PRIVATE_FAILURE_SECRET: 1 },
});
const delivery = {
  window_hours: 24, healthy: false, attention_reasons: ['native_push.expired_processing_claims'],
  web_push_subscription_count: 15, native_push_active_device_count: 7,
  channels: { email: channel(3, 2, 0, 10, 1), web_push: channel(5, 1, 0, 12, 0), native_push: channel(4, 3, 1, 8, 2) },
};

test('admin operations reveals scoped counters and isolates an unavailable section', async ({ page }) => {
  const calls = new Map();
  let releaseDelivery;
  const deliveryGate = new Promise(resolve => { releaseDelivery = resolve; });
  let failHttp = false;
  await page.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
  });
  await page.route('**/api/admin/operations/**', async route => {
    const key = new URL(route.request().url()).pathname.split('/').pop();
    calls.set(key, (calls.get(key) || 0) + 1);
    if ((key === 'realtime-redis' && calls.get(key) === 1) || (key === 'http' && failHttp)) {
      return route.fulfill({ status: key === 'http' ? 403 : 503, json: { detail: { message: 'PRIVATE_ERROR_SECRET' } } });
    }
    if (key === 'external-delivery' && calls.get(key) === 1) await deliveryGate;
    const metrics = { http, 'postgres-pool': postgres, 'realtime-redis': redis, 'external-delivery': delivery }[key];
    return route.fulfill({ json: { status: 'ok', metrics } });
  });

  try {
    await page.goto('/registration');
    const handle = 'pwops' + Date.now().toString(36);
    await page.getByLabel('Как вас называть?').fill('Operations fixture');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button', { name: 'Продолжить' }).click();
    await page.getByLabel('Пароль', { exact: true }).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button', { name: 'Войти в PubChat' }).click();
    await expect(page).toHaveURL(/\/$/);
    // View-only synthetic role. All admin API requests are intercepted above;
    // server-side permissions are covered independently by the PG/API test.
    await page.evaluate(async () => {
      const app = document.querySelector('#app').__vue_app__;
      const store = app.config.globalProperties.$store;
      store.commit('setUser', { ...store.getters.getUser, global_role: 'admin' });
      await app.config.globalProperties.$router.push({ name: 'AdminOperations' });
    });
    await expect(page.getByRole('heading', { name: 'Операции', exact: true })).toBeVisible();

    const pg = page.getByRole('article', { name: 'PostgreSQL' });
    const httpCard = page.getByRole('article', { name: 'HTTP API' });
    const redisCard = page.getByRole('article', { name: 'Realtime Redis' });
    const deliveryCard = page.getByRole('article', { name: 'Внешняя доставка' });
    await expect(pg.getByText('Занято соединений', { exact: true })).toBeVisible();
    await expect(pg.getByText('0,6%', { exact: true })).toBeVisible();
    await expect(pg.getByText('Текущий процесс', { exact: true })).toBeVisible();
    await expect(httpCard.getByText('0,6%', { exact: true })).toBeVisible();
    await expect(redisCard.getByRole('alert')).toContainText('Не удалось получить метрики');
    await expect(deliveryCard).toHaveAttribute('aria-busy', 'true');
    await expect(deliveryCard.getByRole('status')).toContainText('Загружаем метрики');
    await expect(page.getByRole('button', { name: 'Обновить все метрики' })).toBeDisabled();

    releaseDelivery();
    await expect(deliveryCard.getByRole('heading', { name: 'Email' })).toBeVisible();
    for (const name of ['Web Push', 'Native Push']) await expect(deliveryCard.getByRole('heading', { name })).toBeVisible();
    await expect(deliveryCard.getByText('Native Push: есть зависшие задания.', { exact: true })).toBeVisible();
    await expect(deliveryCard.getByText('Не доставлено за окно', { exact: true })).toHaveCount(3);
    const retry = redisCard.getByRole('button', { name: 'Повторить: Realtime Redis' });
    await retry.focus();
    await retry.press('Enter');
    await expect(redisCard.getByText('95%', { exact: true })).toBeVisible();
    await expect(redisCard.getByText('Пул Redis близок к лимиту.', { exact: true })).toBeVisible();
    await expect(redisCard.getByText('Сервер сообщил о других причинах предупреждения.', { exact: true })).toBeVisible();
    expect(Object.fromEntries(calls)).toEqual({ http: 1, 'postgres-pool': 1, 'realtime-redis': 2, 'external-delivery': 1 });

    failHttp = true;
    await page.getByRole('button', { name: 'Обновить все метрики' }).click();
    await expect(httpCard.getByRole('alert')).toContainText('Недостаточно прав администратора');
    await expect(httpCard.getByText('0,6%', { exact: true })).toHaveCount(0);
    await expect(pg.getByText('0,6%', { exact: true })).toBeVisible();
    await expect(deliveryCard.getByRole('heading', { name: 'Native Push' })).toBeVisible();
    await expect(page.locator('.operations-view')).not.toContainText('PRIVATE_');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await expect(page.getByRole('button', { name: 'Обновить все метрики' })).toBeVisible();
  } finally {
    releaseDelivery();
  }
});
