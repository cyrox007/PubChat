import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Seed only fresh synthetic accounts/reports in the existing isolated DB.
// All queue reads/permissions are actual same-origin HTTP, not mock data.
function fixture(baseURL, accountUid, handle, action, rows = []) {
  if (new URL(baseURL).hostname !== '127.0.0.1' || process.env.DB_HOST !== '127.0.0.1'
    || process.env.DB_NAME !== 'chat_browser_ci' || process.env.DB_USER !== 'pubchat'
    || !/^(?:true|1)$/i.test(process.env.DEBUG || '')) throw new Error('Isolated browser CI required');
  execFileSync('python', ['-c', `
import json, os, re, sys, psycopg2
from uuid import UUID
uid, handle, action = str(UUID(sys.argv[1])), sys.argv[2], sys.argv[3]
rows = json.loads(sys.argv[4])
assert re.fullmatch(r'pwqueue[0-9a-f]{20}', handle)
assert action in ('seed', 'moderator', 'admin', 'user', 'cleanup')
assert os.environ['DB_HOST'] == '127.0.0.1' and os.environ['DB_NAME'] == 'chat_browser_ci'
assert os.environ['DB_USER'] == 'pubchat'
conn = psycopg2.connect(host='127.0.0.1', port=int(os.environ['DB_PORT']), dbname='chat_browser_ci',
    user='pubchat', password=os.environ['DB_PASSWORD'])
try:
    with conn:
        with conn.cursor() as cur:
            cur.execute("""SELECT p.uid FROM accounts a JOIN personas p ON p.account_uid=a.uid
                WHERE a.uid=%s AND p.handle=%s AND p.display_name=%s
                AND a.created_at >= (now() AT TIME ZONE 'utc') - interval '30 minutes'
                AND a.deleted_at IS NULL AND a.status='active' FOR UPDATE OF a""", (uid, handle, 'Queue fixture '+handle))
            assert cur.rowcount == 1, 'Expected exactly one fresh synthetic account'
            source, = cur.fetchone()
            role = 'moderator' if action == 'seed' else 'user' if action == 'cleanup' else action
            cur.execute("SELECT id FROM platform_roles WHERE name=%s", (role,))
            role_id, = cur.fetchone()
            cur.execute("DELETE FROM account_roles WHERE account_uid=%s", (uid,))
            cur.execute("INSERT INTO account_roles (account_uid, role_id) VALUES (%s, %s)", (uid, role_id))
            if action == 'seed':
                for row in rows:
                    identifier = str(UUID(row['uid']))
                    assert row['status'] in ('triage','in_review','escalated','resolved','dismissed')
                    assert row['priority'] in ('high','normal','low')
                    assert row['category'] in ('violence','privacy','spam','minor_safety','fraud','impersonation','hate')
                    assert row['assigned'] in ('mine','unassigned')
                    if row['status'] in ('resolved','dismissed'): assert row['assigned']=='unassigned'
                    cur.execute("""INSERT INTO trust_safety_reports
                    (uid, reporter_account_uid, target_account_uid, source_type, source_uid, category,
                     priority, description, status, assigned_to_account_uid, assigned_at, created_at,
                     updated_at, resolution_code, public_explanation, resolved_at)
                    VALUES (%s,%s,%s,'persona',%s,%s,%s,'Private fixture description',%s,%s,
                    CASE WHEN %s IS NULL THEN NULL ELSE '2026-01-01'::timestamp END,
                    '2026-01-01','2026-01-01',%s,%s,%s)""",
                    (identifier, uid, uid, source, row['category'], row['priority'], row['status'],
                    uid if row['assigned']=='mine' else None, uid if row['assigned']=='mine' else None,
                    'handled' if row['status']=='resolved' else 'no_violation' if row['status']=='dismissed' else None,
                    'Synthetic public '+row['status'] if row['status'] in ('resolved','dismissed') else None,
                    '2026-01-02' if row['status'] in ('resolved','dismissed') else None))
            if action == 'cleanup':
                for row in rows:
                    cur.execute("DELETE FROM trust_safety_reports WHERE uid=%s AND reporter_account_uid=%s AND target_account_uid=%s",
                        (str(UUID(row['uid'])), uid, uid))
finally:
    conn.close()
`, accountUid, handle, action, JSON.stringify(rows)], {stdio: 'pipe', timeout: 10000});
}
const syncRole = async (page, role) => {
  const identity = page.waitForResponse(r => r.url().endsWith('/api/identity/v2/me') && r.status() === 200);
  await page.reload();
  const response = await identity;
  const body = await response.json();
  expect(body.user.global_role).toBe(role);
  expect(body.role).toBe(role);
  const authorization = await response.request().headerValue('authorization');
  expect(Boolean(authorization)).toBe(true);
  return {uid: body.account.uid, authorization};
};
const getQueue = (page, authorization, params = {}) => page.request.get('/api/trust-safety/v1/queue', {
  headers: { Authorization: authorization }, params,
});
const rank = {high:0, normal:1, low:2};
const row = (status, priority, category, assigned='mine') => ({uid:randomUUID(), status, priority, category, assigned});

test('real role-gated report action center separates archive, paginates and rejects stale scope', async ({page, baseURL, browser}, testInfo) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register = () => Promise.reject(new Error('Disabled for isolated fixture'));
  });
  const handle = 'pwqueue' + randomUUID().replaceAll('-', '').slice(0,20);
  const active = [
    ...Array.from({length:3}, () => row('in_review','high','violence')),
    ...Array.from({length:16}, (_, i) => row(i === 0 ? 'escalated' : 'in_review','normal','privacy')),
    ...Array.from({length:2}, () => row('in_review','low','spam')),
  ];
  // One archive category per baseline project isolates actual closed rows
  // from concurrently running fixtures. Closed claims are always null.
  const archiveCategory = {chromium:'minor_safety', firefox:'fraud', webkit:'impersonation', 'mobile-chromium':'hate', chrome:'minor_safety', edge:'fraud', 'iphone-webkit':'impersonation'}[testInfo.project.name];
  expect(archiveCategory).toBeTruthy();
  const archivePriority = archiveCategory === 'minor_safety' ? 'high' : 'normal';
  const resolved = row('resolved',archivePriority,archiveCategory,'unassigned');
  const dismissed = row('dismissed',archivePriority,archiveCategory,'unassigned');
  const free = row('triage','high','violence','unassigned');
  const rows = [...active,resolved,dismissed,free];
  let uid, secondUid, secondHandle;
  try {
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Queue fixture '+handle);
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    const ordinary = await syncRole(page,'user');
    uid = ordinary.uid;
    expect((await getQueue(page,ordinary.authorization)).status()).toBe(403);
    expect((await getQueue(page,ordinary.authorization,{status:'resolved'})).status()).toBe(403);
    fixture(baseURL,uid,handle,'seed',rows);
    const mod = await syncRole(page,'moderator');
    // Actual API proves server severity order, stable ID ties, exact scoped count.
    const expected = [...active].sort((a,b)=>rank[a.priority]-rank[b.priority] || a.uid.localeCompare(b.uid));
    const first = await getQueue(page,mod.authorization,{assigned:'mine',limit:20,offset:0});
    expect(first.status()).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.pagination).toMatchObject({total:21,count:20,offset:0,limit:20});
    expect(firstBody.reports.map(r=>r.uid)).toEqual(expected.slice(0,20).map(r=>r.uid));
    expect(firstBody.reports.every(r=>!('reporter_account_uid' in r))).toBe(true);
    const second = await getQueue(page,mod.authorization,{assigned:'mine',limit:20,offset:20});
    expect((await second.json()).reports.map(r=>r.uid)).toEqual(expected.slice(20).map(r=>r.uid));
    const unassigned = await getQueue(page,mod.authorization,{assigned:'unassigned',category:'violence',priority:'high',limit:100});
    expect((await unassigned.json()).reports.some(r=>r.uid===free.uid)).toBe(true);
    const filtered = await getQueue(page,mod.authorization,{assigned:'mine',category:'privacy',priority:'normal',status:'escalated'});
    expect((await filtered.json()).reports.map(r=>r.uid)).toEqual([active[3].uid]);

    if (['chromium','chrome','edge'].includes(testInfo.project.name)) await page.setViewportSize({width:1440,height:900});
    if (['mobile-chromium','iphone-webkit'].includes(testInfo.project.name)) await page.setViewportSize({width:390,height:844});
    await page.goto('/trust-safety');
    const list = page.getByRole('region',{name:'Список жалоб'});
    const filter = page.getByRole('region',{name:'Фильтры очереди'});
    const cards = list.locator('.report-card');
    const panel = page.locator('.review-panel');
    const count = list.locator('.queue-count');
    await expect(page.getByRole('button',{name:'Активные жалобы'})).toHaveAttribute('aria-pressed','true');
    const order = await page.evaluate(() => ({
      queue:document.querySelector('.workspace').getBoundingClientRect().top,
      metrics:document.querySelector('.operations-panel').getBoundingClientRect().top,
      viewport:document.documentElement.clientWidth, width:document.documentElement.scrollWidth,
    }));
    expect(order.queue).toBeLessThan(order.metrics);
    expect(order.width).toBeLessThanOrEqual(order.viewport + 1);
    if (['mobile-chromium','iphone-webkit'].includes(testInfo.project.name)) {
      const original = page.viewportSize();
      await page.setViewportSize({width:320,height:original.height});
      await expect(filter).toBeVisible();
      const bounds = await filter.evaluate(node=>({right:node.getBoundingClientRect().right,width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth,queueTop:document.querySelector('.queue-panel').getBoundingClientRect().top,viewportHeight:window.innerHeight}));
      expect(bounds.right).toBeLessThanOrEqual(bounds.width + 1);
      expect(bounds.scroll).toBeLessThanOrEqual(bounds.width + 1);
      expect(bounds.queueTop).toBeLessThan(bounds.viewportHeight - 80);
      if (process.env.PUBCHAT_QUEUE_EVIDENCE === '1') await page.screenshot({path:testInfo.outputPath('queue-320.png')});
      await page.setViewportSize(original);
    }
    await filter.getByLabel('Назначение').selectOption('mine');
    await expect(count).toContainText('21');
    await expect(cards).toHaveCount(20);
    const priorities = await cards.locator('.priority').allTextContents();
    expect(priorities).toEqual(['Высокий','Высокий','Высокий',...Array(16).fill('Обычный'),'Низкий']);
    await expect(cards.first()).toContainText('Моя');
    await expect(cards.first()).toContainText('В очереди:');
    if (process.env.PUBCHAT_QUEUE_EVIDENCE === '1') await page.screenshot({path:testInfo.outputPath('active-queue.png')});
    await list.getByRole('button',{name:'Далее'}).click();
    await expect(count).toContainText('21–21');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Низкий');
    await expect(list.getByRole('button',{name:'Далее'})).toBeDisabled();
    // Real release on the last page removes the only item from the mine
    // filter; bounded pagination moves to the remaining actual first page.
    await cards.first().click();
    await panel.getByRole('button',{name:'Освободить'}).click();
    await expect(count).toContainText('20');
    await expect(cards).toHaveCount(20);
    await expect(panel).toContainText('Выберите жалобу');
    await filter.getByLabel('Назначение').selectOption('unassigned');
    await filter.getByLabel('Категория').selectOption('spam');
    const released = cards.filter({hasText:'Queue fixture '+handle});
    await expect(released).toHaveCount(1);
    await released.click();
    await panel.getByRole('button',{name:'Взять в работу'}).click();
    await expect(released).toHaveCount(0);
    await filter.getByLabel('Назначение').selectOption('mine');
    await filter.getByLabel('Категория').selectOption('');
    await expect(count).toContainText('21');
    await expect(cards).toHaveCount(20);
    await filter.getByLabel('Категория').selectOption('privacy');
    await expect(count).toContainText('16');
    await filter.getByLabel('Статус').selectOption('escalated');
    await expect(cards).toHaveCount(1);
    await expect(cards.first()).toContainText('Эскалация');
    await filter.getByLabel('Приоритет').selectOption('high');
    await expect(list).toContainText('Очередь пуста');
    await expect(count).toContainText('0');
    await filter.getByLabel('Категория').selectOption('');
    await filter.getByLabel('Приоритет').selectOption('');
    await filter.getByLabel('Статус').selectOption('');
    await expect(cards).toHaveCount(20);

    const archiveButton = page.getByRole('button',{name:'Архив жалоб'});
    await page.getByRole('button',{name:'Активные жалобы'}).focus();
    await page.keyboard.press('Tab');
    await expect(archiveButton).toBeFocused();
    await archiveButton.press('Enter');
    await expect(archiveButton).toHaveAttribute('aria-pressed','true');
    await expect(archiveButton).toBeFocused();
    expect(await archiveButton.evaluate(node=>getComputedStyle(node).outlineStyle)).not.toBe('none');
    await expect(filter.getByLabel('Назначение')).toHaveCount(0);
    await filter.getByLabel('Категория').selectOption(archiveCategory);
    await expect(cards).toHaveCount(1);
    await expect(count).toContainText('1');
    await expect(cards.first()).toContainText('Решено');
    const evidence = [];
    page.on('request', r=>{if (/\/reports\/[^/]+\/evidence/.test(r.url())) evidence.push(r.url())});
    await cards.first().click();
    await expect(panel).toContainText('Synthetic public resolved');
    await expect(panel).not.toContainText('Private fixture description');
    if (process.env.PUBCHAT_QUEUE_EVIDENCE === '1') await page.screenshot({path:testInfo.outputPath('archive-summary.png')});
    await expect(panel.getByRole('button',{name:'Взять в работу'})).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'Показать evidence'})).toHaveCount(0);
    await expect(panel.getByRole('button',{name:'Сохранить решение'})).toHaveCount(0);

    // Delay a genuine response after server authorization, not fixture payload.
    let release, sent;
    const pending = new Promise(r=>{release=r}), captured = new Promise(r=>{sent=r});
    let once = true;
    const queueURL = /\/api\/trust-safety\/v1\/queue\?/;
    const delayed = async route=>{
      const params = new URL(route.request().url()).searchParams;
      if (once && params.get('status') === 'resolved') {
        once = false;
        const actual = await route.fetch();
        expect(actual.status()).toBe(200);
        sent();
        await pending;
        // The application may physically cancel the request on scope change.
        await route.fulfill({response:actual}).catch(()=>{});
      } else await route.continue();
    };
    await page.route(queueURL,delayed);
    try {
      await filter.getByRole('button',{name:'Обновить'}).click();
      await captured;
      await filter.getByLabel('Статус').selectOption('dismissed');
      await expect(cards.first()).toContainText('Закрыто');
      await expect(panel).not.toContainText('Synthetic public resolved');
      release();
      await expect(cards).toHaveCount(1);
      await cards.first().click();
      await expect(panel).toContainText('Synthetic public dismissed');
      expect(evidence).toEqual([]);
    } finally {release(); await page.unroute(queueURL,delayed)}

    // Network failure must not look like a real empty result, and must clear
    // old details. Retrying uses real HTTP and recovers.
    const abort = route=>route.abort('failed');
    await page.route(queueURL,abort,{times:1});
    await filter.getByRole('button',{name:'Обновить'}).click();
    await expect(list.getByRole('alert')).toContainText('Не удалось загрузить очередь');
    await expect(cards).toHaveCount(0);
    await expect(panel).not.toContainText('Synthetic public dismissed');
    await list.getByRole('button',{name:'Повторить'}).click();
    await expect(cards).toHaveCount(1);
    await cards.first().click();
    await expect(panel).toContainText('Synthetic public dismissed');

    // Same Account actual administrator; then revoke server-side without
    // refreshing the stale browser hint. API 403 and old case must clear.
    fixture(baseURL,uid,handle,'admin');
    // Actual existing syncIdentity action consumes server /me in-place. The
    // account/role generation must invalidate the old selected case even if
    // both roles are authorized and the URL does not change.
    const changed = page.waitForResponse(r=>r.url().endsWith('/api/identity/v2/me') && r.status()===200);
    await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('syncIdentity'));
    expect((await (await changed).json()).role).toBe('admin');
    await expect(panel).not.toContainText('Synthetic public dismissed');
    await page.getByRole('button',{name:'Активные жалобы'}).click();
    await expect(cards).toHaveCount(20);
    await page.getByRole('button',{name:'Архив жалоб'}).click();
    await filter.getByLabel('Статус').selectOption('resolved');
    await expect(cards).toHaveCount(1);
    await cards.first().click();
    await expect(panel).toContainText('Synthetic public resolved');
    if (testInfo.project.name === 'chromium') {
      // Same-role ACCOUNT switch in place: register a second real account
      // and use its actual login response with the existing session action.
      // Keep old-account HTTP response held across the switch.
      secondHandle = 'pwqueue'+randomUUID().replaceAll('-','').slice(0,20);
      const secondary = await browser.newContext({baseURL,serviceWorkers:'block'});
      try {
        const secondPage = await secondary.newPage();
        await secondPage.goto('/registration');
        await secondPage.getByLabel('Как вас называть?').fill('Queue fixture '+secondHandle);
        await secondPage.getByLabel('Уникальный адрес').fill(secondHandle);
        await secondPage.getByRole('button',{name:'Продолжить'}).click();
        await secondPage.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
        await secondPage.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
        await secondPage.getByRole('button',{name:'Войти в PubChat'}).click();
        await expect(secondPage).toHaveURL(/\/$/);
        secondUid = (await syncRole(secondPage,'user')).uid;
        fixture(baseURL,secondUid,secondHandle,'admin');
      } finally { await secondary.close(); }
      const loginInPlace = async (identifier, expectedUid) => {
        const csrf = await page.request.get('/api/csrf/get');
        expect(csrf.status()).toBe(200);
        const device = await page.evaluate(()=>localStorage.getItem('pubchat-auth-device-id'));
        const response = await page.request.post('/api/identity/v2/login',{
          headers:{'X-CSRF-Token':(await csrf.json()).csrf_token,'X-PubChat-Device-ID':device},
          data:{identifier,password:'BrowserGate-2026!'},
        });
        expect(response.status()).toBe(200);
        const identity = await response.json();
        expect(identity.account.uid).toBe(expectedUid);
        expect(identity.role).toBe('admin');
        await page.evaluate(data=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('applyIdentitySession',data),identity);
      };
      await page.getByRole('button',{name:'Активные жалобы'}).click();
      await expect(count).toContainText('21');
      let unblock, ready;
      const wait = new Promise(r=>{unblock=r}), observed = new Promise(r=>{ready=r});
      let firstOnly = true;
      const hold = async route=>{
        if (!firstOnly) return route.continue();
        firstOnly = false;
        const actual = await route.fetch();
        expect((await actual.json()).pagination.total).toBe(21);
        ready();
        await wait;
        await route.fulfill({response:actual}).catch(()=>{});
      };
      await page.route(queueURL,hold);
      try {
        await filter.getByRole('button',{name:'Обновить'}).click();
        await observed;
        await loginInPlace(secondHandle,secondUid);
        await expect(count).toContainText('0');
        await expect(cards).toHaveCount(0);
        unblock();
        await expect(list).toContainText('Очередь пуста');
        await expect(panel).not.toContainText('Synthetic public resolved');
        await loginInPlace(handle,uid);
        await expect(count).toContainText('21');
      } finally {unblock(); await page.unroute(queueURL,hold)}
      await page.getByRole('button',{name:'Архив жалоб'}).click();
      await expect(cards).toHaveCount(1);
      await cards.first().click();
      await expect(panel).toContainText('Synthetic public resolved');
    }
    fixture(baseURL,uid,handle,'user');
    await filter.getByRole('button',{name:'Обновить'}).click();
    await expect(list.getByRole('alert')).toContainText('Нет доступа к очереди платформы');
    await expect(cards).toHaveCount(0);
    await expect(panel).not.toContainText('Synthetic public resolved');
    await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('syncIdentity'));
    await expect(cards).toHaveCount(0);
    await page.goto('/trust-safety');
    await expect(page).toHaveURL(/\/$/);
  } finally {
    if(secondUid)fixture(baseURL,secondUid,secondHandle,'cleanup');
    if(uid)fixture(baseURL,uid,handle,'cleanup',rows);
  }
});
