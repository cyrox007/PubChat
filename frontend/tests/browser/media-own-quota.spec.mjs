import { expect, test } from '@playwright/test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const runFile = promisify(execFile);
import { randomUUID } from 'node:crypto';

// Seed only the two actual synthetic registration Accounts using existing
// quota primitives. No global setting, asset, provider or real user writes.
async function seedQuota(baseURL, fixtures) {
  if (new URL(baseURL).hostname !== '127.0.0.1' || process.env.DB_HOST !== '127.0.0.1'
    || process.env.DB_NAME !== 'chat_browser_ci' || process.env.DB_USER !== 'pubchat'
    || !/^(?:true|1)$/i.test(process.env.DEBUG || '')) throw new Error('Isolated browser CI required');
  await runFile('python',['-c',`
import os, re, sys, asyncio, json
from uuid import UUID, uuid4
from sqlalchemy import select
from components.identity.model import Account, Persona
from components.media.quota_service import set_account_quota_override, reserve_media_bytes, commit_media_bytes
from components.model_registry import ensure_models_registered
from database import Database
fixtures=json.loads(sys.argv[1])
assert len(fixtures)==2 and len({item['uid'] for item in fixtures})==2
assert os.environ['DB_HOST']=='127.0.0.1' and os.environ['DB_NAME']=='chat_browser_ci' and os.environ['DB_USER']=='pubchat'
async def run():
    ensure_models_registered()
    async with Database.sessionmaker()() as db:
        async with db.begin():
            for fixture in fixtures:
                uid, handle=UUID(fixture['uid']),fixture['handle']
                limit, used, reserved=map(int,(fixture['limit'],fixture['used'],fixture['reserved']))
                assert re.fullmatch(r'pwownquota[0-9a-f]{16}',handle)
                row=(await db.execute(select(Account.uid).join(Persona, Persona.account_uid==Account.uid)
                    .where(Account.uid==uid, Persona.handle==handle, Persona.display_name=='Own quota '+handle,
                           Account.status=='active',Account.deleted_at.is_(None)))).scalar_one()
                assert row==uid
                await set_account_quota_override(db,uid,limit)
                for size, commit in ((used,True),(reserved,False)):
                    if size:
                        key=uuid4()
                        await reserve_media_bytes(db,uid,key,size,ttl_seconds=300)
                        if commit:
                            await commit_media_bytes(db,uid,key,verified_size_bytes=size)
    await Database.dispose()
asyncio.run(run())
`,JSON.stringify(fixtures)],{cwd:new URL('../../../backend/',import.meta.url),timeout:30000,maxBuffer:65536});
}
const password='BrowserGate-2026!';
const path='/api/media/v1/quota';
const witness=page=>page.waitForResponse(r=>r.url().endsWith(path)&&r.request().method()==='GET'&&r.status()===200);
const panel=page=>page.getByRole('region',{name:'Использование хранилища'});
const digits=value=>String(value).replace(/[^0-9]/g,'');
const checkBytes=async(card,key,value)=>expect.poll(async()=>digits(await card.locator(`[data-quota="${key}"]`).textContent())).toBe(value);
const own=async page=>{
  // Enter through the actual Account menu without a full reload, so a held
  // old-context response can still race with the next mounted Account card.
  await page.locator('.persona-trigger').click();
  await page.getByRole('menuitem',{name:'Мой образ'}).click();
  await expect(page).toHaveURL(/\/profile\/[^/]+$/);
  const card=panel(page);
  await expect(card).toBeVisible();
  await expect(card.locator('[data-quota="used"]')).toBeVisible();
  return card;
};
async function register(page,handle){
  await page.goto('/registration');
  await page.getByLabel('Как вас называть?').fill('Own quota '+handle);
  await page.getByLabel('Уникальный адрес').fill(handle);
  await page.getByRole('button',{name:'Продолжить'}).click();
  await page.getByLabel('Пароль',{exact:true}).fill(password);
  await page.getByLabel('Повторите пароль').fill(password);
  await page.getByRole('button',{name:'Войти в PubChat'}).click();
  await expect(page).toHaveURL(/\/$/);
  const identity=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.dispatch('syncIdentity'));
  return identity.account.uid;
}
test('own Account quota summary keeps exact bytes and discards late previous identity response',async({browser,baseURL},testInfo)=>{
  test.setTimeout(120000);
  const handles=Array.from({length:2},()=> 'pwownquota'+randomUUID().replaceAll('-','').slice(0,16));
  const {viewport,deviceScaleFactor,hasTouch,isMobile,userAgent,locale,timezoneId}=testInfo.project.use;
  const options={viewport,deviceScaleFactor,hasTouch,isMobile,userAgent,locale,timezoneId,baseURL,serviceWorkers:'block'};
  // Preserve actual mobile profile; also check both desktop and narrow desktop.
  const first=await browser.newContext({...options,...(!isMobile?{viewport:{width:1440,height:900}}:{})});
  const second=await browser.newContext({...options,...(!isMobile?{viewport:{width:390,height:844}}:{})});
  let release;
  try{
    const page=await first.newPage(), other=await second.newPage();
    const accountA=await register(page,handles[0]);
    const accountB=await register(other,handles[1]);
    const initialRequest=witness(page);
    let card=await own(page);
    const initial=await initialRequest;
    const auth=await initial.request().headerValue('authorization');
    expect(Boolean(auth)).toBe(true);
    expect(initial.headers()['cache-control']).toBe('no-store');
    const initialQuota=(await initial.json()).quota;
    // The local/isolated main fixture starts with NULL; integrated admin
    // policy tests may intentionally configure then restore a global value.
    // Validate the actual server snapshot, never change global policy here.
    expect(initialQuota).toEqual({limit_bytes:initialQuota.limit_bytes,used_bytes:'0',reserved_bytes:'0',remaining_bytes:initialQuota.limit_bytes ?? '0'});
    if(initialQuota.limit_bytes===null){
      await expect(card.locator('[data-quota="limit"]')).toHaveText('Не настроен');
      await expect(card).toContainText('Новые резервы недоступны');
    }else{
      await checkBytes(card,'limit',initialQuota.limit_bytes);
    }

    // One bounded, asynchronous fixture process keeps Playwright responsive
    // even on slow runners; no browser action or server response is mocked.
    await seedQuota(baseURL,[
      {uid:accountA,handle:handles[0],limit:'9223372036854775807',used:'9007199254740993',reserved:'17'},
      {uid:accountB,handle:handles[1],limit:'111',used:'3',reserved:'5'},
    ]);
    await card.getByRole('button',{name:'Обновить квоту'}).click();
    await checkBytes(card,'limit','9223372036854775807');
    await checkBytes(card,'used','9007199254740993');
    await checkBytes(card,'reserved','17');
    await checkBytes(card,'remaining',(9223372036854775807n-9007199254740993n-17n).toString());
    expect(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);

    const otherCard=await own(other);
    await checkBytes(otherCard,'used','3');
    await checkBytes(otherCard,'remaining','103');
    // B is independently verified. Release its browser context now; the
    // stale-response experiment logs B in on the first real tab later.
    await second.close();
    // Forged selectors cannot change the Account; the response contains only
    // the four own ledger counters and no identity or media metadata.
    const tampered=await page.request.get(path+'?account_uid='+accountB,{headers:{Authorization:auth}});
    // auth obtained before own page refresh may remain valid, session same.
    expect(tampered.status()).toBe(200);
    expect((await tampered.json()).quota).toEqual({
      limit_bytes:'9223372036854775807',used_bytes:'9007199254740993',reserved_bytes:'17',
      remaining_bytes:(9223372036854775807n-9007199254740993n-17n).toString(),
    });

    // Same Account's additional Persona uses exactly the same summary.
    const persona=page.getByRole('region',{name:'Мои образы'});
    await persona.getByPlaceholder('second.persona').fill(handles[0]+'.p');
    // existing 32-char handle cap includes fixture suffix
    const name=persona.getByPlaceholder('Другой образ');
    await name.fill('Second own quota Persona');
    await persona.getByRole('button',{name:'Создать образ'}).click();
    const row=persona.locator('li').filter({hasText:'Second own quota Persona'});
    await expect(row).toBeVisible();
    await row.getByRole('button',{name:'Выбрать'}).click();
    await expect(row).toContainText('Активен');
    card=panel(page);
    await checkBytes(card,'used','9007199254740993');

    // Viewing a public profile never makes a quota request.
    let foreignReads=0;
    const watch=r=>{if(r.url().endsWith(path))foreignReads+=1;};
    page.on('request',watch);
    await page.locator('a[href="/people"]:visible').first().click();
    const search=page.getByPlaceholder('Имя, @handle или интересы');
    await search.fill(handles[1]);
    await search.press('Enter');
    await page.getByRole('link',{name:'Own quota '+handles[1],exact:true}).click();
    await expect(page).toHaveURL(new RegExp('/profile/'+accountB+'$'));
    await expect(page.getByRole('heading',{name:'Own quota '+handles[1]})).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    page.off('request',watch);
    expect(foreignReads).toBe(0);
    card=await own(page);

    // Explicit temporary HTTP outage; values disappear rather than look current.
    await page.route('**'+path,r=>r.fulfill({status:503,contentType:'application/json',body:'{"detail":{"error_type":"media_quota_unavailable"}}'}),{times:1});
    await card.getByRole('button',{name:'Обновить квоту'}).click();
    await expect(card.getByRole('alert')).toBeVisible();
    await expect(card.locator('[data-quota]')).toHaveCount(0);
    await card.getByRole('button',{name:'Повторить'}).click();
    await checkBytes(card,'used','9007199254740993');

    // Hold a REAL, successful old Account response after network completion.
    // Logout and login with B on the same tab while the response is pending.
    let acquired,failed;
    const held=new Promise((resolve,reject)=>{acquired=resolve;failed=reject;});
    const gate=new Promise(resolve=>{release=resolve;});
    let oldResponseStatus;
    let disposed;
    const done=new Promise(resolve=>{disposed=resolve;});
    await page.route('**'+path,async route=>{
      try{
        const response=await route.fetch();
        oldResponseStatus=response.status();
        acquired();
        await gate;
        // May be aborted by the quota component; never apply it to new scope.
        await route.fulfill({response}).catch(()=>{});
      }catch(error){failed(error);throw error;}finally{disposed();}
    },{times:1});
    await card.getByRole('button',{name:'Обновить квоту'}).click();
    await held;
    expect(oldResponseStatus).toBe(200);
    await expect(card.locator('[data-quota]')).toHaveCount(0);
    await page.locator('.persona-trigger').click();
    await page.getByRole('menuitem',{name:'Выйти'}).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(panel(page)).toHaveCount(0);
    await page.getByLabel('Логин или email').fill(handles[1]);
    await page.getByLabel('Пароль').fill(password);
    await page.getByRole('button',{name:'Войти'}).click();
    await expect(page).toHaveURL(/\/$/);
    const newCard=await own(page);
    await checkBytes(newCard,'used','3');
    release(); await done;
    await checkBytes(newCard,'used','3');
    await checkBytes(newCard,'remaining','103');
    expect(await newCard.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    expect((await page.request.get(path,{headers:{Authorization:auth}})).status()).toBe(401);
  } finally {release?.();await first.close();await second.close();}
});
