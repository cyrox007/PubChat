import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// The mutable policy is one global singleton. Run this real write scenario
// exactly once in an isolated browser-CI DB, not simultaneously per engine.
function roleFixture(baseURL, accountUid, handle, role) {
  if (new URL(baseURL).hostname !== '127.0.0.1' || process.env.DB_HOST !== '127.0.0.1'
    || process.env.DB_NAME !== 'chat_browser_ci' || process.env.DB_USER !== 'pubchat'
    || !/^(?:true|1)$/i.test(process.env.DEBUG || '')) throw new Error('Isolated browser CI required');
  execFileSync('python', ['-c', `
import os, re, sys, psycopg2
from uuid import UUID
uid, handle, role = str(UUID(sys.argv[1])), sys.argv[2], sys.argv[3]
assert re.fullmatch(r'pwquota[0-9a-f]{20}', handle)
assert role in ('user','moderator','admin')
assert os.environ['DB_HOST']=='127.0.0.1' and os.environ['DB_NAME']=='chat_browser_ci'
assert os.environ['DB_USER']=='pubchat'
conn=psycopg2.connect(host='127.0.0.1', port=int(os.environ['DB_PORT']), dbname='chat_browser_ci',
    user='pubchat', password=os.environ['DB_PASSWORD'])
try:
    with conn:
        with conn.cursor() as cur:
            cur.execute("""SELECT a.uid FROM accounts a JOIN personas p ON p.account_uid=a.uid
                WHERE a.uid=%s AND p.handle=%s AND p.display_name=%s
                AND a.created_at >= (now() AT TIME ZONE 'utc') - interval '30 minutes'
                AND a.deleted_at IS NULL AND a.status='active' FOR UPDATE OF a""",
                (uid,handle,'Quota fixture '+handle))
            assert cur.rowcount==1
            cur.execute("SELECT id FROM platform_roles WHERE name=%s",(role,))
            role_id,=cur.fetchone()
            cur.execute("DELETE FROM account_roles WHERE account_uid=%s",(uid,))
            cur.execute("INSERT INTO account_roles (account_uid,role_id) VALUES (%s,%s)",(uid,role_id))
finally:
    conn.close()
`, accountUid, handle, role], {stdio:'pipe',timeout:10000});
}
const syncRole = async (page, role) => {
  const identity=page.waitForResponse(r=>r.url().endsWith('/api/identity/v2/me')&&r.status()===200);
  // Use the application's real /me action in place. A navigation can
  // invalidate a just-observed response body before Playwright reads it.
  const body=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('syncIdentity'));
  const response=await identity;
  expect(body.role).toBe(role); expect(body.user.global_role).toBe(role);
  const authorization=await response.request().headerValue('authorization');
  expect(Boolean(authorization)).toBe(true);
  return {uid:body.account.uid,legacyUid:body.user.uid,authorization};
};
const register = async (page,handle) => {
  await page.addInitScript(()=>{if('serviceWorker' in navigator)navigator.serviceWorker.register=()=>Promise.reject(new Error('Disabled for isolated fixture'));});
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('Quota fixture '+handle);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  return syncRole(page,'user');
};

const root='/api/admin/media-quota';
const read=async(page,auth,path='/default',status=200)=>{
  const response=await page.request.get(root+path,{headers:{Authorization:auth}});
  expect(response.status()).toBe(status);
  if(status===200){expect(response.headers()['cache-control']).toBe('no-store');return (await response.json()).quota;}
};

test('actual administrators review exact quota changes and conflicting drafts before save',async({page,browser,baseURL},testInfo)=>{
  test.skip(testInfo.project.name!=='chromium','One isolated global policy mutation; two actual browser contexts');
  test.setTimeout(120000);
  const handles=Array.from({length:2},()=> 'pwquota'+randomUUID().replaceAll('-','').slice(0,20));
  const second=await browser.newContext({baseURL,viewport:{width:390,height:844},serviceWorkers:'block'});
  let first, other, otherIdentity;
  const panelFor=(p)=>p.getByRole('region',{name:'Общая квота медиа'});
  async function global(p){
    await p.goto('/admin/operations');
    const panel=panelFor(p);
    await expect(panel.getByRole('button',{name:'Сохранить лимит'})).toBeVisible();
    return panel;
  }
  async function draft(panel,value){
    const unset=panel.getByLabel('Лимит не задан (новые резервы запрещены)');
    if(await unset.isChecked())await unset.uncheck();
    await panel.getByLabel('Лимит в байтах').fill(value);
    await expect(panel.getByRole('button',{name:'Сохранить лимит'})).toBeDisabled();
    await panel.getByLabel('Подтверждаю изменение общего лимита всех Account без индивидуального лимита').check();
  }
  async function save(p,panel,path,status){
    const response=p.waitForResponse(r=>r.url().endsWith(root+path)&&r.request().method()==='PATCH');
    await panel.getByRole('button',{name:'Сохранить лимит'}).click();
    const res=await response;expect(res.status()).toBe(status);return res;
  }
  try{
    await page.setViewportSize({width:1440,height:900});
    const user=await register(page,handles[0]);
    await read(page,user.authorization,'/default',403);
    roleFixture(baseURL,user.uid,handles[0],'moderator');
    const mod=await syncRole(page,'moderator');
    await read(page,mod.authorization,'/default',403);
    roleFixture(baseURL,user.uid,handles[0],'admin');
    first=await syncRole(page,'admin');
    const original=await read(page,first.authorization);
    expect(original.default_limit_bytes).toBeNull();expect(original.audit).toEqual([]);

    other=await second.newPage();
    const secondUser=await register(other,handles[1]);
    roleFixture(baseURL,secondUser.uid,handles[1],'admin');
    otherIdentity=await syncRole(other,'admin');
    const a=await global(page), b=await global(other);
    await draft(a,'81');
    await draft(b,'9007199254740993'); // precision above JS safe integer
    await save(page,a,'/default',200);
    await expect(a).toContainText('Лимит сохранён.');
    const current=await read(page,first.authorization);
    expect(current).toMatchObject({default_limit_bytes:'81',audit:[{actor_account_uid:first.uid,old_limit_bytes:null,new_limit_bytes:'81'}]});
    await save(other,b,'/default',409);
    await expect(b.getByRole('alert')).toContainText('Лимит уже изменён');
    await expect(b.getByLabel('Лимит в байтах')).toHaveValue('9007199254740993');
    await expect(b.getByRole('button',{name:'Сохранить лимит'})).toBeDisabled();
    await b.getByRole('button',{name:'Обновить и проверить'}).click();
    await expect(b).toContainText('Состояние обновлено');
    await expect(b.getByLabel('Лимит в байтах')).toHaveValue('9007199254740993');
    await b.getByLabel('Подтверждаю изменение общего лимита всех Account без индивидуального лимита').check();
    await save(other,b,'/default',200);
    const exact=await read(other,otherIdentity.authorization);
    expect(exact.default_limit_bytes).toBe('9007199254740993');
    expect(exact.audit).toHaveLength(2);
    expect(exact.audit[0].actor_account_uid).toBe(otherIdentity.uid);
    expect(await b.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);

    // Select the real legacy user from existing Admin users UI; quota owner is
    // resolved by the existing server overview to the independent Account UID.
    await page.goto('/admin/profiles');
    await page.getByPlaceholder('Имя, email, телефон или UUID').fill(handles[1]);
    const row=page.locator('tbody tr').filter({hasText:handles[1]});
    await expect(row).toHaveCount(1);
    await row.getByTitle('Открыть пользователя').click();
    await expect(page).toHaveURL(/\/admin\/profile\//);
    const account=page.getByRole('region',{name:'Квота медиа Account'});
    await expect(account.getByLabel('Наследовать общий лимит')).toBeChecked();
    await account.getByLabel('Наследовать общий лимит').uncheck();
    await account.getByLabel('Лимит в байтах').fill('0');
    await account.getByLabel('Подтверждаю изменение лимита этого Account').check();
    await save(page,account,'/accounts/'+otherIdentity.uid,200);
    const override=await read(page,first.authorization,'/accounts/'+otherIdentity.uid);
    expect(override).toMatchObject({target_account_uid:otherIdentity.uid,configured_limit_bytes:'0',effective_limit_bytes:'0',used_bytes:'0',reserved_bytes:'0'});
    const unrelated=await read(page,first.authorization,'/accounts/'+first.uid);
    expect(unrelated.configured_limit_bytes).toBeNull();
    await account.getByLabel('Наследовать общий лимит').check();
    await account.getByLabel('Подтверждаю изменение лимита этого Account').check();
    await save(page,account,'/accounts/'+otherIdentity.uid,200);
    expect((await read(page,first.authorization,'/accounts/'+otherIdentity.uid)).configured_limit_bytes).toBeNull();

    // Explicit restoration, no direct fixture mutation of policy.
    const restore=await global(page);
    await restore.getByLabel('Лимит не задан (новые резервы запрещены)').check();
    await restore.getByLabel('Подтверждаю изменение общего лимита всех Account без индивидуального лимита').check();
    await save(page,restore,'/default',200);
    const final=await read(page,first.authorization);
    expect(final.default_limit_bytes).toBeNull();
    await read(other,otherIdentity.authorization,'/accounts/'+randomUUID(),404);
    // Valid CSRF proof means a forbidden PATCH reaches RBAC, not the CSRF gate.
    const csrf=await other.request.get('/api/csrf/get');
    expect(csrf.ok()).toBe(true);
    const invalid=await other.request.patch(root+'/default',{
      headers:{Authorization:otherIdentity.authorization,'X-CSRF-Token':(await csrf.json()).csrf_token},
      data:{limit_bytes:'9223372036854775808',expected_revision:final.revision,expected_default_revision:final.default_revision},
    });
    expect(invalid.status()).toBe(422);
    expect(await read(other,otherIdentity.authorization)).toEqual(final);

    roleFixture(baseURL,first.uid,handles[0],'user');
    const revoked=await syncRole(page,'user');
    await expect(restore).toHaveCount(0);
    await read(page,revoked.authorization,'/default',403);
    const proof=await page.request.get('/api/csrf/get');
    const denied=await page.request.patch(root+'/default',{
      headers:{Authorization:revoked.authorization,'X-CSRF-Token':(await proof.json()).csrf_token},
      data:{limit_bytes:'1',expected_revision:final.revision,expected_default_revision:final.default_revision},
    });
    expect(denied.status()).toBe(403);
    expect((await denied.json()).detail.error_type).toBe('admin_required');
    expect(await read(other,otherIdentity.authorization)).toEqual(final);
  }finally{await second.close();}
});
