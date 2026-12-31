import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Assign roles only to the exact freshly registered synthetic account in the
// existing loopback browser-CI database. No application role assignment API,
// injected Vuex role or production connection is used.
const fixtureRole = (baseURL, accountUid, handle, role) => {
  const url = new URL(baseURL);
  if (url.hostname !== '127.0.0.1' || process.env.DB_HOST !== '127.0.0.1'
    || process.env.DB_NAME !== 'chat_browser_ci' || process.env.DB_USER !== 'pubchat'
    || !/^(?:true|1)$/i.test(process.env.DEBUG || '')) {
    throw new Error('Role fixture requires isolated loopback browser CI');
  }
  execFileSync('python', ['-c', `
import os, re, sys, psycopg2
from uuid import UUID
uid, handle, role = str(UUID(sys.argv[1])), sys.argv[2], sys.argv[3]
assert re.fullmatch(r'pwmod[0-9a-f]{20}', handle)
assert role in ('user', 'moderator', 'admin')
assert os.environ['DB_HOST'] == '127.0.0.1'
assert os.environ['DB_NAME'] == 'chat_browser_ci'
assert os.environ['DB_USER'] == 'pubchat'
conn = psycopg2.connect(host='127.0.0.1', port=int(os.environ['DB_PORT']), dbname='chat_browser_ci',
    user='pubchat', password=os.environ['DB_PASSWORD'])
try:
    with conn:
        with conn.cursor() as cur:
            cur.execute("""SELECT a.uid FROM accounts a JOIN personas p ON p.account_uid=a.uid
                WHERE a.uid=%s AND p.handle=%s AND p.display_name='Navigation fixture'
                AND a.created_at >= (now() AT TIME ZONE 'utc') - interval '15 minutes'
                AND a.deleted_at IS NULL AND a.status='active' FOR UPDATE OF a""", (uid, handle))
            assert cur.rowcount == 1, 'Expected exactly one fresh synthetic account'
            cur.execute("SELECT id FROM platform_roles WHERE name=%s", (role,))
            role_id, = cur.fetchone()
            cur.execute("DELETE FROM account_roles WHERE account_uid=%s", (uid,))
            cur.execute("INSERT INTO account_roles (account_uid, role_id) VALUES (%s, %s)", (uid, role_id))
finally:
    conn.close()
`, accountUid, handle, role], {stdio: 'pipe', timeout: 5000});
};

const syncRole = async (page, role) => {
  const identity = page.waitForResponse(r => r.url().endsWith('/api/identity/v2/me') && r.status() === 200);
  await page.reload();
  const response = await identity;
  const body = await response.json();
  expect(body.user.global_role).toBe(role);
  expect(body.role).toBe(role);
  const authorization = await response.request().headerValue('authorization');
  expect(Boolean(authorization)).toBe(true);
  await expect(page.getByRole('button', {name: 'Меню профиля'})).toBeVisible();
  return {uid: body.account.uid, authorization};
};

const openMenu = async page => {
  const trigger = page.getByRole('button', {name: 'Меню профиля'});
  await trigger.focus();
  await trigger.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
};

const apiStatus = async (page, authorization, path, status) => {
  const response = await page.request.get('/api' + path, {headers: {Authorization: authorization}});
  expect(response.status(), path).toBe(status);
};

test('actual platform roles discover only their authorized navigation', async ({page, baseURL}) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
  });
  const handle = 'pwmod' + randomUUID().replaceAll('-', '').slice(0, 20);
  let uid;
  try {
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Navigation fixture');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button', {name: 'Продолжить'}).click();
    await page.getByLabel('Пароль', {exact: true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button', {name: 'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    const ordinary = await syncRole(page, 'user');
    uid = ordinary.uid;
    await openMenu(page);
    await expect(page.getByRole('menuitem', {name: 'Жалобы платформы'})).toHaveCount(0);
    await expect(page.getByRole('menuitem', {name: 'Управление'})).toHaveCount(0);
    await page.goto('/trust-safety');
    await expect(page).toHaveURL(/\/$/);
    await apiStatus(page, ordinary.authorization, '/trust-safety/v1/queue', 403);

    fixtureRole(baseURL, uid, handle, 'moderator');
    const moderator = await syncRole(page, 'moderator');
    await openMenu(page);
    const complaints = page.getByRole('menuitem', {name: 'Жалобы платформы'});
    await expect(complaints).toBeVisible();
    await expect(complaints).toHaveAttribute('href', '/trust-safety');
    await expect(page.getByRole('menuitem', {name: 'Управление'})).toHaveCount(0);
    await complaints.focus();
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/trust-safety/v1/queue') && r.status() === 200, {timeout: 15000}),
      complaints.press('Enter'),
    ]);
    await expect(page).toHaveURL(/\/trust-safety$/);
    await expect(page.getByRole('heading', {name: 'Очередь жалоб платформы'})).toBeVisible();
    await expect(page.getByRole('button', {name: 'Меню профиля'})).toHaveAttribute('aria-expanded', 'false');
    for (const [route, api] of [['/admin', '/admin/dashboard/stats'], ['/admin/profiles', '/admin/users'], ['/admin/operations', '/admin/operations/http']]) {
      await page.goto(route);
      await expect(page).toHaveURL(/\/$/);
      await apiStatus(page, moderator.authorization, api, 403);
    }

    fixtureRole(baseURL, uid, handle, 'admin');
    const administrator = await syncRole(page, 'admin');
    await openMenu(page);
    await expect(page.getByRole('menuitem', {name: 'Жалобы платформы'})).toBeVisible();
    const manage = page.getByRole('menuitem', {name: 'Управление'});
    await expect(manage).toBeVisible();
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/api/admin/dashboard/stats') && r.status() === 200, {timeout: 15000}),
      manage.click(),
    ]);
    await expect(page).toHaveURL(/\/admin$/);
    await expect(page.getByRole('heading', {name: 'Административная консоль'})).toBeVisible();
    await apiStatus(page, administrator.authorization, '/trust-safety/v1/queue', 200);
    await apiStatus(page, administrator.authorization, '/admin/operations/http', 200);

    fixtureRole(baseURL, uid, handle, 'user');
    // Server authority is revoked immediately, even before the browser refreshes its identity hint.
    await apiStatus(page, administrator.authorization, '/trust-safety/v1/queue', 403);
    await apiStatus(page, administrator.authorization, '/admin/dashboard/stats', 403);
    await syncRole(page, 'user');
    await expect(page).toHaveURL(/\/$/);
    await openMenu(page);
    await expect(page.getByRole('menuitem', {name: 'Жалобы платформы'})).toHaveCount(0);
    await expect(page.getByRole('menuitem', {name: 'Управление'})).toHaveCount(0);
  } finally {
    if (uid) fixtureRole(baseURL, uid, handle, 'user');
  }
});
