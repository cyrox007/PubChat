import { expect, test, devices } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const password='BrowserGate-2026!';
const backendDir=fileURLToPath(new URL('../../../backend/',import.meta.url));
// Only the explicitly isolated local/CI disposable PostgreSQL database and
// an Account created in this browser scenario. No real user or policy bypass.
function restrictionFixture(action,uid,handle){
  const out=execFileSync(process.env.PUBCHAT_TEST_PYTHON||'python',['-c',`
import asyncio,os,sys,uuid
from sqlalchemy import select
from components.identity.model import Account,AccountRole,Persona
from components.moderation.account_access import active_account_access_restriction
from components.moderation.policy import issue_platform_restriction,revoke_platform_restriction
from components.moderation.schemas import PlatformRestrictionCreateRequest,PlatformRestrictionRevokeRequest
from components.model_registry import ensure_models_registered
from database import Database
assert os.environ.get('DB_HOST')=='127.0.0.1'
assert os.environ.get('DB_NAME') in ('chat_browser_ci','pubchat_restricted_117')
action,raw,handle=sys.argv[1:4]
uid=uuid.UUID(raw)
assert handle.startswith('pwrestr') and action in ('issue','issue_second','verify','revoke')
ensure_models_registered()
async def main():
    async with Database.sessionmaker()() as db:
        persona=(await db.execute(select(Persona).where(Persona.account_uid==uid,Persona.is_primary.is_(True)))).scalar_one()
        assert persona.handle==handle
        active=await active_account_access_restriction(db,uid)
        if action=='verify':
            print('active' if active else 'lifted')
            return
        actor=uuid.uuid4()
        db.add(Account(uid=actor,status='active',trust_level='new'))
        await db.flush()
        db.add(AccountRole(account_uid=actor,role_id=3))
        await db.commit()
        if action in ('issue','issue_second'):
            assert (active is None)==(action=='issue')
            explanation='Синтетическое ограничение — тест' if action=='issue' else 'Второе синтетическое ограничение — тест'
            result=await issue_platform_restriction(db,actor,PlatformRestrictionCreateRequest(target_account_uid=uid,capability='account.access',reason_code='platform_suspension',public_explanation=explanation,duration_minutes=60))
            assert result['capability']=='account.access'
        else:
            assert active is not None
            result=await revoke_platform_restriction(db,actor,active.uid,PlatformRestrictionRevokeRequest(reason='Синтетическое решение — тест'))
            assert result['status']=='revoked'
        print('ok')
asyncio.run(main())
`,action,uid,handle],{cwd:backendDir,stdio:'pipe',encoding:'utf8'});
  return out.trim().split('\n').pop();
}
test('restricted account never reports restored access after failed scoped read',async({browser},testInfo)=>{
  test.setTimeout(120000);
  const base=new URL(process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173');
  expect(['127.0.0.1','localhost']).toContain(base.hostname);
  const profile=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
  const context=await browser.newContext({...profile,baseURL:base.href,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(15000);
  const handle='pwrestr'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const register=async(login,name)=>{
    await page.goto('/registration',{waitUntil:'domcontentloaded'});
    await page.getByLabel('Как вас называть?').fill(name);
    await page.getByLabel('Уникальный адрес').fill(login);
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
  };
  const login=async(name)=>{
    // Route transitions can still show the previous discovery cards with
    // buttons also named «Войти». Wait for the settled login route and
    // submit only the actual authentication form, not a room join action.
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator('.app-content > .route-view-frame')).toHaveCount(1);
    await expect(page.locator('.ui-route-enter-active,.ui-route-leave-active')).toHaveCount(0);
    await expect(page.locator('.app-content')).toHaveAttribute('aria-busy','false');
    const form=page.locator('.route-view-frame main[aria-labelledby="login-title"] form.auth-form');
    await expect(form).toBeVisible();
    await form.getByLabel('Логин или email').fill(name);
    await form.getByPlaceholder('Ваш пароль').fill(password);
    await form.getByRole('button',{name:'Войти',exact:true}).click();
  };
  const logout=async()=>{
    const trigger=page.locator('.persona-trigger');
    await expect(trigger).toBeVisible();
    await trigger.click();
    await page.getByRole('menuitem',{name:'Выйти'}).click();
    await expect(page).toHaveURL(/\/login$/);
  };
  const hasRestriction=()=>page.evaluate(()=>Boolean(document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccessRestriction));
  const routePattern='**/api/trust-safety/v1/me/restrictions?**';
  try{
    await register(handle,'Ограниченный участник — тест');
    const uid=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccount.uid);
    await logout();
    expect(restrictionFixture('issue',uid,handle)).toBe('ok');
    expect(restrictionFixture('verify',uid,handle)).toBe('active');
    await page.route(routePattern,route=>route.fulfill({status:503,json:{detail:{error_type:'fixture_unavailable'}}}),{times:1});
    const realMe=page.waitForResponse(r=>r.url().endsWith('/api/identity/v2/me')&&r.status()===200);
    await login(handle);
    await expect(page).toHaveURL(/\/safety\/restricted$/);
    const shell=page.locator('.restricted-shell');
    await expect(shell.getByText('Не удалось загрузить сведения об ограничении.')).toBeVisible();
    expect(await hasRestriction()).toBe(true);
    expect(restrictionFixture('verify',uid,handle)).toBe('active');
    await page.screenshot({path:testInfo.outputPath('restricted-503.png')});
    await expect(shell.getByText('Активного ограничения доступа больше нет.')).toHaveCount(0);
    await expect(shell.getByRole('button',{name:'Вернуться',exact:true})).toHaveCount(0);
    const retry=shell.getByRole('button',{name:'Повторить'});
    await expect(retry).toBeVisible();
    await expect(retry).toBeFocused();
    for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
      await page.setViewportSize({width,height:844});
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const m=await shell.evaluate(el=>({width:innerWidth,scroll:document.documentElement.scrollWidth,targets:[...el.querySelectorAll('button')].filter(b=>b.getClientRects().length).map(b=>({w:b.getBoundingClientRect().width,h:b.getBoundingClientRect().height}))}));
      expect(m.width).toBe(width);expect(m.scroll).toBeLessThanOrEqual(width+1);
      for(const b of m.targets){expect(b.w).toBeGreaterThanOrEqual(44);expect(b.h).toBeGreaterThanOrEqual(44);}
      if(width===390)await page.screenshot({path:testInfo.outputPath('restricted-503-safe.png')});
    }
    await page.setViewportSize({width:390,height:844});
    // Prove the backend still forbids a real protected endpoint using the
    // authenticated synthetic request's headers (never print credentials).
    const me=await realMe;
    const headers=await me.request().allHeaders();
    const protectedRead=await context.request.get(new URL('/api/spaces/v1',base).href,{headers:{authorization:headers.authorization,'x-pubchat-device-id':headers['x-pubchat-device-id']}});
    expect(protectedRead.status()).toBe(403);
    expect((await protectedRead.json()).detail.error_type).toBe('account_access_restricted');
    await retry.press('Enter');
    await expect(shell.getByText('Синтетическое ограничение — тест')).toBeVisible();
    await expect(shell.getByRole('button',{name:'Повторить'})).toHaveCount(0);
    const refresh=shell.getByRole('button',{name:'Проверить ограничение'});
    expect(await hasRestriction()).toBe(true);
    // A contradictory successful-but-empty list cannot clear a live /me gate.
    await page.route(routePattern,r=>r.fulfill({status:200,json:{restrictions:[]}}),{times:1});
    await refresh.click();
    await expect(retry).toBeVisible();
    expect(await hasRestriction()).toBe(true);
    await retry.click();
    await expect(shell.getByText('Синтетическое ограничение — тест')).toBeVisible();
    // A confirmed appeal followed by a failed projection read must not
    // invite a duplicate mutation. Retry reloads the actual persisted appeal.
    await shell.getByLabel('Апелляция').fill('Синтетическая апелляция с достаточным текстом.');
    await page.route('**/api/trust-safety/v1/me/restriction-appeals?**',r=>r.fulfill({status:503,json:{detail:{error_type:'fixture_unavailable'}}}),{times:1});
    const posted=page.waitForResponse(r=>r.url().includes('/api/trust-safety/v1/restrictions/')&&r.url().endsWith('/appeals')&&r.request().method()==='POST');
    await shell.getByRole('button',{name:'Отправить апелляцию'}).click();
    expect((await posted).ok()).toBeTruthy();
    await expect(shell.getByText('Апелляция отправлена на независимый пересмотр.')).toBeVisible();
    await expect(retry).toBeFocused();
    await expect(shell.getByRole('button',{name:'Отправить апелляцию'})).toHaveCount(0);
    await retry.click();
    await expect(shell.locator('.appeal-status')).toContainText('Синтетическая апелляция');
    await expect(shell.getByRole('button',{name:'Отправить апелляцию'})).toHaveCount(0);
    // Hold the genuine old Account response, exit, sign in as a different
    // synthetic Account and release the read. The old data cannot reappear.
    let start,release;
    const held=new Promise(r=>start=r),barrier=new Promise(r=>release=r);
    await page.route(routePattern,async r=>{
      const actual=await r.fetch(); start();
      await barrier;
      try {await r.fulfill({response:actual});} catch {/* browser may cancel the old document's request */}
    },{times:1});
    await refresh.click();await held;
    await shell.getByRole('button',{name:'Выйти из аккаунта'}).click();
    await expect(page).toHaveURL(/\/login$/);
    const other=handle+'n';
    await register(other,'Другой участник — тест');
    release();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator('.restricted-shell')).toHaveCount(0);
    expect(await hasRestriction()).toBe(false);
    await logout();
    await login(handle);
    await expect(page).toHaveURL(/\/safety\/restricted$/);
    await expect(shell.getByText('Синтетическое ограничение — тест')).toBeVisible();
    // Existing policy permits multiple active account.access decisions.
    // Preserve the newest authoritative decision and don't mistake one
    // revoked decision for full restoration.
    await shell.getByRole('button',{name:'Выйти из аккаунта'}).click();
    await expect(page).toHaveURL(/\/login$/);
    expect(restrictionFixture('issue_second',uid,handle)).toBe('ok');
    await login(handle);
    await expect(page).toHaveURL(/\/safety\/restricted$/);
    await expect(shell.locator('.decision-card')).toContainText('Второе синтетическое ограничение — тест');
    await expect(shell.locator('.history-card')).toContainText('Синтетическое ограничение — тест');
    expect(restrictionFixture('revoke',uid,handle)).toBe('ok');
    expect(restrictionFixture('verify',uid,handle)).toBe('active');
    await refresh.click();
    await expect(shell.locator('.decision-card')).toContainText('Синтетическое ограничение — тест');
    await expect(shell.locator('.appeal-status')).toContainText('Синтетическая апелляция');
    expect(await hasRestriction()).toBe(true);
    // A real admin fixture revokes the restriction. If scoped reads fail
    // after /me sees the lift, keep this view fail-closed until explicit Retry.
    expect(restrictionFixture('revoke',uid,handle)).toBe('ok');
    expect(restrictionFixture('verify',uid,handle)).toBe('lifted');
    await page.route(routePattern,r=>r.fulfill({status:503,json:{detail:{error_type:'fixture_unavailable'}}}),{times:1});
    await refresh.click();
    await expect(retry).toBeVisible();
    await expect(page).toHaveURL(/\/safety\/restricted$/);
    await expect(shell.getByRole('button',{name:'Вернуться',exact:true})).toHaveCount(0);
    await retry.click();
    await expect(page).toHaveURL(/\/safety$/);
    expect(await hasRestriction()).toBe(false);
    await expect(page.locator('.restricted-shell')).toHaveCount(0);
  }finally{await context.close();}
});
