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
assert re.fullmatch(r'pwlex[0-9a-f]{20}', handle)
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
                (uid,handle,'Lexicon fixture '+handle))
            assert cur.rowcount==1
            cur.execute("SELECT id FROM platform_roles WHERE name=%s",(role,))
            role_id,=cur.fetchone()
            cur.execute("DELETE FROM account_roles WHERE account_uid=%s",(uid,))
            cur.execute("INSERT INTO account_roles (account_uid,role_id) VALUES (%s,%s)",(uid,role_id))
finally:
    conn.close()
`, accountUid, handle, role], {stdio:'pipe',timeout:10000});
}
function cleanupFixture(baseURL, accounts, original) {
  if (new URL(baseURL).hostname!=='127.0.0.1' || process.env.DB_HOST!=='127.0.0.1'
    || process.env.DB_NAME!=='chat_browser_ci'||process.env.DB_USER!=='pubchat'
    || !/^(?:true|1)$/i.test(process.env.DEBUG||'')) throw new Error('Isolated browser CI required');
  execFileSync('python',['-c',`
import os, sys, json, re, psycopg2
from uuid import UUID
fixtures=json.loads(sys.argv[1])
original=json.loads(sys.argv[2])
uids=[str(UUID(item['uid'])) for item in fixtures]
assert len(uids)==2 and len(set(uids))==2
assert os.environ['DB_HOST']=='127.0.0.1' and os.environ['DB_NAME']=='chat_browser_ci'
assert os.environ['DB_USER']=='pubchat'
conn=psycopg2.connect(host='127.0.0.1', port=int(os.environ['DB_PORT']), dbname='chat_browser_ci',
    user='pubchat',password=os.environ['DB_PASSWORD'])
try:
    with conn:
        with conn.cursor() as cur:
            for item in fixtures:
                assert re.fullmatch(r'pwlex[0-9a-f]{20}',item['handle'])
                cur.execute("""SELECT a.uid FROM accounts a JOIN personas p ON p.account_uid=a.uid
                    WHERE a.uid=%s AND p.handle=%s AND p.display_name=%s
                    AND a.created_at >= (now() AT TIME ZONE 'utc') - interval '30 minutes'""",
                    (item['uid'],item['handle'],'Lexicon fixture '+item['handle']))
                assert cur.rowcount==1
            cur.execute("SELECT active_revision, mode, updated_by_account_uid FROM moderation_lexicon_state WHERE id=1 FOR UPDATE")
            revision,mode,actor=cur.fetchone()
            if actor is not None:
                assert str(actor) in uids, 'Unexpected concurrent policy actor; no cleanup'
            assert original['active_revision']==0 and original['mode']=='off' and original['activation_generation']==0
            cur.execute("SELECT count(*) FROM moderation_lexicon_audit WHERE actor_account_uid IS NULL OR NOT(actor_account_uid = ANY(%s::uuid[]))",(uids,))
            assert cur.fetchone()[0]==0, 'Unrelated audit, refuse cleanup'
            cur.execute("SELECT count(*) FROM moderation_lexicon_revisions WHERE created_by_account_uid IS NULL OR NOT(created_by_account_uid = ANY(%s::uuid[]))",(uids,))
            assert cur.fetchone()[0]==0, 'Unrelated revisions, refuse cleanup'
            cur.execute("UPDATE moderation_lexicon_state SET active_revision=0,mode='off',updated_by_account_uid=NULL WHERE id=1")
            cur.execute("DELETE FROM moderation_lexicon_audit WHERE actor_account_uid = ANY(%s::uuid[])",(uids,))
            cur.execute("DELETE FROM moderation_lexicon_revisions WHERE created_by_account_uid = ANY(%s::uuid[])",(uids,))
finally:
    conn.close()
`,JSON.stringify(accounts),JSON.stringify(original)],{stdio:'pipe',timeout:10000});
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
  return {uid:body.account.uid,authorization};
};
const getPolicy = async (page, auth, expectedStatus=200) => {
  const response=await page.request.get('/api/trust-safety/v1/lexicon',{headers:{Authorization:auth}});
  expect(response.status()).toBe(expectedStatus);
  return expectedStatus===200?(await response.json()).policy:null;
};
const getAudit = async (page, auth) => {
  const response=await page.request.get('/api/trust-safety/v1/lexicon/audit',{headers:{Authorization:auth}});
  expect(response.status()).toBe(200);
  return (await response.json()).events;
};
const register = async (page,handle) => {
  await page.addInitScript(()=>{if('serviceWorker' in navigator)navigator.serviceWorker.register=()=>Promise.reject(new Error('Disabled for isolated fixture'));});
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('Lexicon fixture '+handle);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
  await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  return syncRole(page,'user');
};

test('two actual administrators cannot activate stale lexicon and unsaved draft survives review',async({page,browser,baseURL},testInfo)=>{
  test.skip(testInfo.project.name!=='chromium','One real global singleton mutation on isolated browser-CI; other browser lexicon fixture remains unchanged');
  test.setTimeout(120000);
  const handles=Array.from({length:2},()=> 'pwlex'+randomUUID().replaceAll('-','').slice(0,20));
  const accounts=[];
  const second=await browser.newContext({baseURL,viewport:{width:390,height:844},serviceWorkers:'block'});
  let original;
  try {
    await page.setViewportSize({width:1440,height:900});
    const firstIdentity=await register(page,handles[0]);
    accounts.push({uid:firstIdentity.uid,handle:handles[0]});
    await getPolicy(page,firstIdentity.authorization,403);
    roleFixture(baseURL,accounts[0].uid,handles[0],'moderator');
    const mod=await syncRole(page,'moderator');
    await getPolicy(page,mod.authorization,403);
    await page.goto('/trust-safety');
    await expect(page.locator('.lexicon')).toHaveCount(0);
    roleFixture(baseURL,accounts[0].uid,handles[0],'admin');
    const first=await syncRole(page,'admin');
    original=await getPolicy(page,first.authorization);
    expect(original).toMatchObject({active_revision:0,activation_generation:0,mode:'off',enforced:false});
    expect(await getAudit(page,first.authorization)).toEqual([]);

    const other=await second.newPage();
    const otherIdentity=await register(other,handles[1]);
    accounts.push({uid:otherIdentity.uid,handle:handles[1]});
    roleFixture(baseURL,accounts[1].uid,handles[1],'admin');
    const secondIdentity=await syncRole(other,'admin');
    const open=async target=>{
      await target.goto('/trust-safety');
      const panel=target.locator('.lexicon');
      await expect(panel).toBeVisible();
      await panel.getByRole('button',{name:'Управлять правилами'}).click();
      await expect(panel.getByLabel('Основание изменения')).toBeVisible();
      return panel;
    };
    const a=await open(page), b=await open(other);
    const save=async (target,panel,term)=>{
      await panel.getByRole('button',{name:'Добавить правило'}).click();
      await panel.getByLabel('Слово / фраза / основа').fill(term);
      await panel.getByLabel('Основание изменения').fill('Синтетический тест администратора');
      const response=target.waitForResponse(r=>r.url().endsWith('/lexicon/revisions')&&r.request().method()==='POST');
      await panel.getByRole('button',{name:'Сохранить новую ревизию'}).click();
      const saved=await response;
      expect(saved.status()).toBe(201);
      const revision=(await saved.json()).revision.revision;
      await expect(panel).toContainText('Черновик #'+revision+' сохранён');
      return revision;
    };
    const one=await save(page,a,'альфа'), two=await save(other,b,'бета');
    expect(two).not.toBe(one);
    expect((await getPolicy(page,first.authorization)).activation_generation).toBe(0);
    const activate=async (target,panel,name,expected,status)=>{
      const response=target.waitForResponse(r=>r.url().endsWith('/lexicon/activate')&&r.request().method()==='POST');
      await panel.getByRole('button',{name}).click();
      const result=await response;
      expect(result.request().postDataJSON().expected_generation).toBe(expected);
      expect(result.status()).toBe(status);
      return result;
    };
    const accepted=await activate(page,a,'Опубликовать в shadow',0,200);
    const generation=(await accepted.json()).policy.activation_generation;
    expect(generation).toBeGreaterThan(0);
    await expect(a).toContainText('Ревизия активна только в shadow');
    const auditBefore=await getAudit(page,first.authorization);

    const refused=await activate(other,b,'Опубликовать в shadow',0,409);
    expect((await refused.json()).detail.error_type).toBe('lexicon_activation_conflict');
    await expect(b).toContainText('Активная политика изменилась');
    await expect(b.getByLabel('Слово / фраза / основа')).toHaveValue('бета');
    await expect(b.getByRole('button',{name:'Опубликовать в shadow'})).toBeDisabled();
    await expect(b.getByRole('button',{name:'Выключить политику'})).toBeDisabled();
    expect((await getPolicy(page,first.authorization)).active_revision).toBe(one);
    expect(await getAudit(page,first.authorization)).toEqual(auditBefore);

    // Explicit refresh does not destroy unsaved work. Replacing a revision
    // also requires explicit confirmation, not a select side effect.
    await b.getByLabel('Слово / фраза / основа').fill('гамма');
    await b.getByLabel('Загрузить ревизию').selectOption(String(one));
    await expect(b.getByLabel('Слово / фраза / основа')).toHaveValue('гамма');
    await expect(b.getByRole('button',{name:'Заменить черновик выбранной ревизией'})).toBeVisible();
    await b.getByRole('button',{name:'Обновить состояние'}).click();
    await expect(b).toContainText('Текущий черновик сохранён');
    await expect(b.getByLabel('Слово / фраза / основа')).toHaveValue('гамма');
    await expect(b.getByRole('button',{name:'Опубликовать в shadow'})).toBeDisabled();
    const draftResponse=other.waitForResponse(r=>r.url().endsWith('/lexicon/revisions')&&r.request().method()==='POST');
    await b.getByRole('button',{name:'Сохранить новую ревизию'}).click();
    const updated=await draftResponse;
    expect(updated.status()).toBe(201);
    const three=(await updated.json()).revision.revision;
    await expect(b).toContainText('Черновик #'+three+' сохранён');
    const published=await activate(other,b,'Опубликовать в shadow',generation,200);
    const next=(await published.json()).policy.activation_generation;
    expect(next).toBeGreaterThan(generation);
    await expect(b).toContainText('Ревизия активна только в shadow');

    // Old admin cannot disable a newly activated policy either.
    const beforeDisable=await getAudit(page,first.authorization);
    await activate(page,a,'Выключить политику',generation,409);
    await expect(a.getByRole('button',{name:'Выключить политику'})).toBeDisabled();
    expect(await getAudit(page,first.authorization)).toEqual(beforeDisable);
    await a.getByRole('button',{name:'Обновить состояние'}).click();
    await expect(a.getByLabel('Слово / фраза / основа')).toHaveValue('альфа');
    await activate(page,a,'Выключить политику',next,200);
    await expect(a).toContainText('Политика выключена');
    const final=await getPolicy(page,first.authorization);
    expect(final).toMatchObject({mode:'off',active_revision:three,enforced:false});
    expect(final.activation_generation).toBeGreaterThan(next);

    roleFixture(baseURL,accounts[1].uid,handles[1],'moderator');
    await getPolicy(other,secondIdentity.authorization,403);
    // Actual same-account role sync must clear the old lexicon UI.
    await other.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('syncIdentity'));
    await expect(other.locator('.lexicon')).toHaveCount(0);
  } finally {
    if(original && accounts.length===2)cleanupFixture(baseURL,accounts,original);
    for(const entry of accounts)roleFixture(baseURL,entry.uid,entry.handle,'user');
    await second.close();
  }
});
