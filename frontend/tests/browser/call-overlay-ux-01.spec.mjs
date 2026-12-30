import { expect, test, request, devices } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const password='BrowserGate-2026!';
test('Call overlay real incoming and terminal signaling, responsive controls',async({browser},testInfo)=>{
  test.setTimeout(120000);
  const baseline=process.env.PUBCHAT_CALL_BASELINE==='1';
  const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
  expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
  const prefix='qacall'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const device=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
  const context=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage();
  const peer=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID()}});
  const callerContext=await browser.newContext({baseURL:base,serviceWorkers:'block'});
  const callerPage=await callerContext.newPage();
  const readEvents=()=>callerPage.evaluate(()=>window.__callFixture.events);
  const send=frame=>callerPage.evaluate(payload=>window.__callFixture.socket.send(JSON.stringify(payload)),frame);
  const waitFrame=async type=>{await expect.poll(async()=> (await readEvents()).some(e=>e.type===type),{timeout:16000}).toBe(true);};
  const shot=async name=>{await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));await page.screenshot({path:testInfo.outputPath(`${baseline?'before':'after'}-calls-${name}.png`)});};
  try {
    const csrf=await peer.get('/api/csrf/get');expect(csrf.ok()).toBe(true);
    const token=(await csrf.json()).csrf_token;
    const reg=await peer.post('/api/identity/v2/register',{headers:{'X-CSRF-Token':token},data:{handle:prefix+'caller',display_name:'Тестовый собеседник',password}});
    expect(reg.status(),await reg.text()).toBe(201);
    const body=await reg.json();
    const peerHeaders={'X-CSRF-Token':token,Authorization:`Bearer ${body.access_token}`};
    const privacy=await peer.patch('/api/identity/v2/privacy',{headers:peerHeaders,data:{dm_policy:'everyone'}});
    expect(privacy.ok()).toBe(true);
    const ticket=await peer.post('/api/realtime/v2/tickets',{headers:peerHeaders,data:{target:'messenger'}});
    expect(ticket.status(),await ticket.text()).toBe(201);const ticketValue=(await ticket.json()).ticket;
    await callerPage.goto('/login');
    await callerPage.evaluate(({url,ticket})=>{
      const socket=new WebSocket(url), events=[];
      window.__callFixture={socket,events};
      socket.addEventListener('open',()=>socket.send(JSON.stringify({type:'auth',ticket})));
      socket.addEventListener('message',event=>{const data=JSON.parse(event.data);if(data.type==='ping')socket.send(JSON.stringify({type:'pong'}));else events.push(data);});
    },{url:base.replace(/^http/,'ws')+'/api/ws/v2/calls',ticket:ticketValue});
    await waitFrame('realtime_ready');
    const callReady=new Promise(resolve=>page.on('websocket',socket=>{
      if(socket.url().includes('/api/ws/v2/calls'))socket.on('framereceived',({payload})=>{try{if(JSON.parse(payload).type==='realtime_ready')resolve();}catch{}});
    }));
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Тестовый получатель');
    await page.getByLabel('Уникальный адрес').fill(prefix+'recipient');
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill(password);
    await page.getByLabel('Повторите пароль').fill(password);
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);await callReady;
    const uid=await page.evaluate(()=>document.querySelector('#app').__vue_app__.config.globalProperties.$store.getters.getAccount.uid);
    await page.locator('.mobile-nav').getByRole('link',{name:'Профиль'}).click();
    await page.getByRole('button',{name:'Настроить образ'}).click();
    await page.getByLabel('Кто может начинать личный диалог').selectOption('everyone');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect(page.getByText('Изменения сохранены.',{exact:true})).toBeVisible();
    await page.getByRole('button',{name:'Закрыть настройки'}).click();
    const modal=page.getByRole('dialog',{name:/звонок/i});
    async function offer(mode) {
      const callUid=randomUUID();
      // A signaling fixture, never claim that media was negotiated. It is
      // valid for the server's actual offer/decline contract without capture.
      await send({action:'call_offer',target_uid:uid,call_uid:callUid,mode,sdp:{type:'offer',sdp:'v=0\r\ns=synthetic signaling only\r\n'}});
      await expect(modal).toBeVisible();
      await expect.poll(async()=> (await readEvents()).some(e=>e.call_uid===callUid&&e.signal_type==='call_ringing')).toBe(true);
      return callUid;
    }
    for(const theme of ['light','dark']){
      if(theme==='dark')await page.getByRole('button',{name:'Включить тёмную тему'}).click();
      const beforeFocus=page.getByRole('button',{name:'Настроить образ'});
      await beforeFocus.focus();
      const callUid=await offer('video');
      for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
        await page.setViewportSize({width,height:844});
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        const geometry=await modal.evaluate(el=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,cardHeight:el.querySelector('.call-card').getBoundingClientRect().height,avatarVisible:el.querySelector('.call-avatar').getBoundingClientRect().height>0,controls:[...el.querySelectorAll('button')].map(b=>({text:b.textContent.trim(),width:b.getBoundingClientRect().width,height:b.getBoundingClientRect().height,bottom:b.getBoundingClientRect().bottom})),focused:el.contains(document.activeElement)}));
        console.log('CALL_LAYOUT',theme,JSON.stringify(geometry));
        await shot(`${theme}-${width}`);
        if(!baseline){
          expect(geometry.scrollWidth).toBeLessThanOrEqual(width+1);
          expect(geometry.avatarVisible).toBe(true);
          expect(geometry.focused).toBe(true);
          expect(geometry.controls.every(b=>b.width>=44&&b.height>=44&&b.bottom<=844&&b.text.length>0)).toBe(true);
          await expect(modal.getByText('Входящий звонок')).toBeVisible();
          await expect(modal.getByRole('button',{name:'Принять'})).toBeVisible();
          await expect(modal).toHaveJSProperty('open',true);
          await beforeFocus.evaluate(el=>el.focus());
          await expect.poll(()=>modal.evaluate(el=>el.contains(document.activeElement))).toBe(true);
          await page.keyboard.press('Escape');await expect(modal).toBeVisible();
          await page.keyboard.press('Tab');await expect.poll(()=>modal.evaluate(el=>el.contains(document.activeElement))).toBe(true);
          await page.keyboard.press('Shift+Tab');await expect.poll(()=>modal.evaluate(el=>el.contains(document.activeElement))).toBe(true);
        }
      }
      await modal.getByRole('button',{name:'Отклонить'}).click();
      await expect.poll(async()=> (await readEvents()).some(e=>e.call_uid===callUid&&e.signal_type==='call_decline')).toBe(true);
      await expect(modal.getByText('Звонок завершён')).toBeVisible();
      await modal.getByRole('button',{name:'Закрыть'}).click();await expect(modal).toBeHidden();
      if(!baseline){await expect(beforeFocus).toBeFocused();}
    }
    if(baseline)return;
    const audio=await offer('audio');await expect(modal.getByText('Аудиозвонок',{exact:true})).toBeVisible();
    await send({action:'call_end',call_uid:audio,target_uid:uid,reason:'ended'});
    await expect(modal.getByText('Звонок завершён')).toBeVisible();
    await page.keyboard.press('Escape');await expect(modal).toBeHidden();
    // Deterministic denial of the local media boundary; no camera/mic access
    // and no claim of a real peer-to-peer media session.
    await page.evaluate(()=>{if(navigator.mediaDevices)Object.defineProperty(navigator.mediaDevices,'getUserMedia',{configurable:true,value:()=>Promise.reject(new DOMException('Synthetic permission denial','NotAllowedError'))});});
    const denied=await offer('audio');
    await modal.getByRole('button',{name:'Принять'}).click();
    await expect(modal.getByText('Связь прервана')).toBeVisible();
    await expect(modal.getByRole('alert')).toBeVisible();
    await expect.poll(async()=> (await readEvents()).some(e=>e.call_uid===denied&&e.signal_type==='call_decline')).toBe(true);
    await modal.getByRole('button',{name:'Закрыть'}).click();await expect(modal).toBeHidden();
    await page.setViewportSize({width:390,height:844});
    await page.locator('.mobile-nav a[href="/people"]').click();
    await page.getByPlaceholder('Имя, @handle или интересы').fill(prefix+'caller');
    await page.getByPlaceholder('Имя, @handle или интересы').press('Enter');
    await page.locator(`a[href="/profile/${body.account.uid}"]:visible`).first().click();
    await page.getByRole('button',{name:'Написать'}).click();
    const launcher=page.locator('.call-launcher');
    for(const name of ['Аудиозвонок','Видеозвонок']){
      const button=launcher.getByRole('button',{name});
      await expect(button).toBeVisible();
      await expect(button.locator('svg')).toBeVisible();
      const box=await button.boundingBox();expect(box.width).toBeGreaterThanOrEqual(44);expect(box.height).toBeGreaterThanOrEqual(44);
    }
    // Outgoing launch uses the same existing permission boundary; denied
    // fixture must show a terminal state without sending a new offer.
    const sentBefore=(await readEvents()).filter(e=>e.signal_type==='call_offer').length;
    await launcher.getByRole('button',{name:'Аудиозвонок'}).click();
    await expect(modal.getByRole('alert')).toBeVisible();
    expect((await readEvents()).filter(e=>e.signal_type==='call_offer').length).toBe(sentBefore);
    await modal.getByRole('button',{name:'Закрыть'}).click();await expect(modal).toBeHidden();
  } finally{await callerContext.close();await peer.dispose();await context.close();}
});
