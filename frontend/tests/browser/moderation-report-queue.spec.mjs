import { expect, test, request } from '@playwright/test';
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

// Real synthetic appeal rows; browser/API actions remain server-authoritative.
function appealFixture(baseURL, reviewer, target, action, rows) {
  if (new URL(baseURL).hostname !== '127.0.0.1' || process.env.DB_HOST !== '127.0.0.1'
    || process.env.DB_NAME !== 'chat_browser_ci' || process.env.DB_USER !== 'pubchat'
    || !/^(?:true|1)$/i.test(process.env.DEBUG || '')) throw new Error('Isolated browser CI required');
  return JSON.parse(execFileSync('python', ['-c', `
import json, os, re, sys, psycopg2
from uuid import UUID
reviewer, target, action, rows = map(json.loads, sys.argv[1:])
assert action in ('seed','inspect','cleanup')
assert os.environ['DB_HOST']=='127.0.0.1' and os.environ['DB_NAME']=='chat_browser_ci' and os.environ['DB_USER']=='pubchat'
conn=psycopg2.connect(host='127.0.0.1', port=int(os.environ['DB_PORT']), dbname='chat_browser_ci', user='pubchat', password=os.environ['DB_PASSWORD'])
output=[]
try:
    with conn:
        with conn.cursor() as cur:
            for owner in [reviewer,target]:
                assert re.fullmatch(r'pwqueue[0-9a-f]{20}', owner['handle'])
                cur.execute("""SELECT a.uid FROM accounts a JOIN personas p ON p.account_uid=a.uid
                WHERE a.uid=%s AND p.handle=%s AND p.display_name=%s AND a.created_at >= (now() AT TIME ZONE 'utc') - interval '30 minutes'""",
                (str(UUID(owner['uid'])),owner['handle'],'Queue fixture '+owner['handle']))
                assert cur.rowcount==1
            for row in rows:
                rid, aid = str(UUID(row['rid'])),str(UUID(row['aid']))
                body='Synthetic appeal '+aid
                if action=='seed':
                    cur.execute("""INSERT INTO platform_restrictions (uid,target_account_uid,capability,scope_type,reason_code,public_explanation,origin,status,actor_authority_level,target_authority_level,starts_at,expires_at,created_at,updated_at)
                    VALUES (%s,%s,'messenger.send','platform','fixture',%s,'human','active',1,0,now(),now()+interval '1 hour',now(),now())""",(rid,target['uid'],body))
                    cur.execute("""INSERT INTO platform_restriction_appeals (uid,restriction_uid,appellant_account_uid,body,status,created_at,updated_at)
                    VALUES (%s,%s,%s,%s,'pending',now(),now())""",(aid,rid,target['uid'],body))
                elif action=='inspect':
                    cur.execute("SELECT status, reviewer_account_uid, resolution FROM platform_restriction_appeals WHERE uid=%s AND restriction_uid=%s AND appellant_account_uid=%s",(aid,rid,target['uid']))
                    status, reviewer_uid, resolution=cur.fetchone()
                    cur.execute("SELECT event_type FROM platform_restriction_audit_events WHERE restriction_uid=%s ORDER BY created_at",(rid,))
                    output.append({'status':status,'reviewer':reviewer_uid,'resolution':resolution,'events':[x[0] for x in cur.fetchall()]})
                else:
                    cur.execute("DELETE FROM platform_restrictions WHERE uid=%s AND target_account_uid=%s",(rid,target['uid']))
finally:
    conn.close()
print(json.dumps(output))
`,JSON.stringify({uid:reviewer.uid,handle:reviewer.handle}),JSON.stringify({uid:target.uid,handle:target.handle}),JSON.stringify(action),JSON.stringify(rows)],{stdio:'pipe',timeout:10000}).toString());
}

const appealListURL = /\/api\/trust-safety\/v1\/restriction-appeals\?/;
const barrier = () => { let release; const wait = new Promise(r=>{release=r}); return {wait,release}; };

test('real appeal responses and mutations cannot survive identity or reviewer scope loss', async ({page, baseURL}, testInfo) => {
  test.setTimeout(120_000);
  const register = async p => {
    await p.addInitScript(()=>{ if ('serviceWorker' in navigator) navigator.serviceWorker.register=()=>Promise.reject(new Error('Disabled for isolated fixture')); });
    const handle='pwqueue'+randomUUID().replaceAll('-','').slice(0,20);
    await p.goto('/registration');
    await p.getByLabel('Как вас называть?').fill('Queue fixture '+handle);
    await p.getByLabel('Уникальный адрес').fill(handle);
    await p.getByRole('button',{name:'Продолжить'}).click();
    await p.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await p.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await p.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(p).toHaveURL(/\/$/);
    const response=await syncIdentity('user');
    return {uid:response.account.uid,handle};
  };
  let reviewer, target;
  const rows=[{rid:randomUUID(),aid:randomUUID()},{rid:randomUUID(),aid:randomUUID()}];
  const details=page.locator('.appeal-detail');
  const panel=page.locator('.appeal-review').filter({has:page.getByRole('heading',{name:'Апелляции на platform-ограничения'})});
  const refresh=page.locator('.filters').getByRole('button',{name:'Обновить'});
  const cards=panel.locator('.appeal-card');
  const syncIdentity=async role=>{
    const pending=page.waitForResponse(r=>r.url().endsWith('/api/identity/v2/me')&&r.status()===200);
    await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('syncIdentity'));
    const identity=await (await pending).json();
    expect(identity.role).toBe(role);
    return identity;
  };
  const login=async(owner,role)=>{
    const csrf=await page.request.get('/api/csrf/get'); expect(csrf.status()).toBe(200);
    const device=await page.evaluate(()=>localStorage.getItem('pubchat-auth-device-id'));
    const response=await page.request.post('/api/identity/v2/login',{headers:{'X-CSRF-Token':(await csrf.json()).csrf_token,'X-PubChat-Device-ID':device},data:{identifier:owner.handle,password:'BrowserGate-2026!'}});
    expect(response.status()).toBe(200);
    const identity=await response.json(); expect(identity.account.uid).toBe(owner.uid); expect(identity.role).toBe(role);
    await page.evaluate(data=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('applyIdentitySession',data),identity);
    return identity;
  };
  const selectAppeal=async(uid,refreshList=true)=>{
    await expect(panel.locator('.appeal-list')).toHaveAttribute('aria-busy','false');
    const pending=page.waitForResponse(r=>appealListURL.test(r.url())&&r.status()===200);
    if(refreshList) await refresh.click();
    const list=(await (await pending).json()).appeals;
    const index=list.findIndex(a=>a.uid===uid); expect(index).toBeGreaterThanOrEqual(0);
    await expect(cards).toHaveCount(list.length);
    await cards.nth(index).click();
    await expect(details).toContainText('Synthetic appeal '+uid);
  };
  try {
    reviewer=await register(page);
    // Secondary account is setup, not the tested display/authorization flow.
    // Use the existing real isolated API registration pattern instead of a
    // second browser process + repeated full reload (local WebKit crashed
    // before entering Trust & Safety). Its login below remains in real UI.
    const api=await request.newContext({baseURL});
    try {
      const handle='pwqueue'+randomUUID().replaceAll('-','').slice(0,20);
      const csrf=await api.get('/api/csrf/get'); expect(csrf.status()).toBe(200);
      const response=await api.post('/api/identity/v2/register',{headers:{'X-CSRF-Token':(await csrf.json()).csrf_token},data:{handle,display_name:'Queue fixture '+handle,password:'BrowserGate-2026!',social_intent:'open'}});
      expect(response.status()).toBe(201);
      const identity=await response.json(); expect(identity.role).toBe('user');
      target={uid:identity.account.uid,handle,authorization:'Bearer '+identity.access_token};
    } finally {await api.dispose();}
    fixture(baseURL,reviewer.uid,reviewer.handle,'admin');
    await syncIdentity('admin');
    appealFixture(baseURL,reviewer,target,'seed',rows);
    const ordinary=await page.request.get('/api/trust-safety/v1/restriction-appeals',{headers:{Authorization:target.authorization}});
    expect(ordinary.status()).toBe(403);
    await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$router.push('/trust-safety'));
    await expect(page).toHaveURL(/\/trust-safety$/);
    await selectAppeal(rows[0].aid);
    // Genuine authorized list response held across actual DB role revocation.
    const read=barrier(), captured=barrier(), readDone=barrier();
    const hold=async route=>{ const actual=await route.fetch(); expect(actual.status()).toBe(200); captured.release(); await read.wait; try { await route.fulfill({response:actual}).catch(()=>{}); } finally { readDone.release(); } };
    await page.route(appealListURL,hold,{times:1});
    try {
      await refresh.click(); await captured.wait;
      fixture(baseURL,reviewer.uid,reviewer.handle,'user');
      await syncIdentity('user');
      console.log('APPEAL_SCOPE_BEFORE_RELEASE',JSON.stringify({cards:await cards.count(),selected:(await details.textContent()).includes('Synthetic appeal '+rows[0].aid)}));
      await expect(cards).toHaveCount(0,{timeout:2500});
      await expect(details).not.toContainText('Synthetic appeal '+rows[0].aid);
      read.release(); await readDone.wait;
      await expect(cards).toHaveCount(0);
    } finally { read.release(); await page.unroute(appealListURL,hold); }
    fixture(baseURL,reviewer.uid,reviewer.handle,'admin');
    await syncIdentity('admin');
    await selectAppeal(rows[0].aid);
    // Claim response already committed on server, but delivered after select B.
    const claim=barrier(), claimed=barrier(); let claimRequests=0;
    const claimURL=new RegExp('/restriction-appeals/'+rows[0].aid+'/claim$');
    const holdClaim=async route=>{claimRequests++;const actual=await route.fetch();expect(actual.status()).toBe(200);claimed.release();await claim.wait;await route.fulfill({response:actual}).catch(()=>{});};
    await page.route(claimURL,holdClaim);
    try {
      await details.getByRole('button',{name:'Взять апелляцию'}).click();await claimed.wait;
      await selectAppeal(rows[1].aid);
      claim.release();
      await expect(details).toContainText('Synthetic appeal '+rows[1].aid);
      await expect(details.getByRole('button',{name:'Взять апелляцию'})).toBeEnabled();
      expect(claimRequests).toBe(1);
      expect(appealFixture(baseURL,reviewer,target,'inspect',rows)[0]).toMatchObject({status:'pending',reviewer:reviewer.uid,events:['appeal_claimed']});
    } finally {claim.release();await page.unroute(claimURL,holdClaim);}
    await selectAppeal(rows[0].aid);
    await expect(details.locator('.appeal-decision')).toBeVisible();
    const write=barrier(), wrote=barrier(); let writes=0;
    const resolveURL=new RegExp('/restriction-appeals/'+rows[0].aid+'$');
    const holdResolve=async route=>{writes++;const actual=await route.fetch();expect(actual.status()).toBe(200);wrote.release();await write.wait;await route.fulfill({response:actual}).catch(()=>{});};
    await page.route(resolveURL,holdResolve);
    try {
      await details.getByLabel('Обоснование').fill('Synthetic final decision');
      await details.getByRole('button',{name:'Завершить пересмотр'}).click();await wrote.wait;
      // Actual second Account is ordinary; no appeal data/actions survive.
      await login(target,'user');
      await expect(cards).toHaveCount(0);
      await expect(details.locator('.appeal-decision')).toHaveCount(0);
      write.release();
      await expect(details).not.toContainText('Synthetic final decision');
      expect(writes).toBe(1);
      expect(appealFixture(baseURL,reviewer,target,'inspect',rows)[0]).toMatchObject({status:'upheld',reviewer:reviewer.uid,resolution:'Synthetic final decision',events:['appeal_claimed','appeal_upheld']});
    } finally {write.release();await page.unroute(resolveURL,holdResolve);}
    await login(reviewer,'admin');
    await selectAppeal(rows[1].aid);
    await expect(details.getByRole('button',{name:'Взять апелляцию'})).toBeEnabled();
    // Real CSRF rejection of an old mutation held across a same-role Account
    // switch. It must not be replayed as the new (also privileged) Account.
    const reject=barrier(), rejected=barrier(); let rejectedRequests=0;
    const rejectURL=new RegExp('/restriction-appeals/'+rows[1].aid+'/claim$');
    const holdReject=async route=>{
      rejectedRequests++;
      const headers={...await route.request().allHeaders(),'x-csrf-token':'deliberately-invalid-synthetic'};
      const actual=await route.fetch({headers});
      expect(actual.status()).toBe(403);
      expect(JSON.stringify(await actual.json())).toContain('CSRF');
      rejected.release();await reject.wait;await route.fulfill({response:actual}).catch(()=>{});
    };
    await page.route(rejectURL,holdReject);
    try {
      await details.getByRole('button',{name:'Взять апелляцию'}).click();await rejected.wait;
      fixture(baseURL,target.uid,target.handle,'admin');
      const newList=page.waitForResponse(r=>appealListURL.test(r.url())&&r.status()===200);
      await login(target,'admin');
      await newList;
      await expect(details).toContainText('Выберите апелляцию');
      reject.release();
      await selectAppeal(rows[1].aid);
      await expect(details.getByRole('button',{name:'Взять апелляцию'})).toBeEnabled();
      expect(rejectedRequests).toBe(1);
      expect(appealFixture(baseURL,reviewer,target,'inspect',rows)[1]).toMatchObject({status:'pending',reviewer:null,events:[]});
    } finally {reject.release();await page.unroute(rejectURL,holdReject);}
    // Server authorization can disappear before the local role hint updates.
    // Real 403 must hide list/detail and allow a deliberate authorized retry.
    fixture(baseURL,target.uid,target.handle,'user');
    const denied=page.waitForResponse(r=>appealListURL.test(r.url())&&r.status()===403);
    await refresh.click(); await denied;
    await expect(panel.getByRole('alert')).toContainText('Нет доступа к очереди апелляций');
    await expect(cards).toHaveCount(0);
    await expect(details).not.toContainText('Synthetic appeal '+rows[1].aid);
    fixture(baseURL,target.uid,target.handle,'admin');
    await panel.getByRole('button',{name:'Повторить'}).click();
    await expect(cards.first()).toBeVisible();
    // Actual logout revokes the browser session while an authorized list is
    // held; whether the router unmounts or remains, nothing can repopulate.
    await selectAppeal(rows[1].aid);
    const logoutRead=barrier(), logoutCaptured=barrier(), logoutDone=barrier();
    const holdLogout=async route=>{const actual=await route.fetch();expect(actual.status()).toBe(200);logoutCaptured.release();await logoutRead.wait;try{await route.fulfill({response:actual}).catch(()=>{});}finally{logoutDone.release();}};
    await page.route(appealListURL,holdLogout,{times:1});
    try {
      await refresh.click();await logoutCaptured.wait;
      const signedOut=page.waitForResponse(r=>r.url().endsWith('/api/identity/v2/logout')&&r.status()===200);
      await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('logout'));
      await signedOut;
      await expect(cards).toHaveCount(0);
      logoutRead.release();await logoutDone.wait;
      await expect(cards).toHaveCount(0);
      await expect(page.locator('.appeal-body')).toHaveCount(0);
    } finally {logoutRead.release();await page.unroute(appealListURL,holdLogout);}
    console.log('APPEAL_SCOPE_PASS',testInfo.project.name);
  } finally {
    if(reviewer&&target)appealFixture(baseURL,reviewer,target,'cleanup',rows);
    if(reviewer)fixture(baseURL,reviewer.uid,reviewer.handle,'cleanup');
    if(target)fixture(baseURL,target.uid,target.handle,'cleanup');
  }
});
