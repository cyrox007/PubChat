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

// Real signed-in browser, backend signaling and rendered video pixels; the two
// media boundaries are synthetic so this is not physical camera/RTC acceptance.
test('Active video controls remain readable over bright and dark synthetic frames',async({browser},testInfo)=>{
  test.setTimeout(120000);
  const base=process.env.PUBCHAT_BROWSER_BASE_URL||'http://127.0.0.1:4173';
  expect(['127.0.0.1','localhost']).toContain(new URL(base).hostname);
  const prefix='qacontrast'+Date.now().toString(36)+Math.random().toString(36).slice(2,5);
  const device=testInfo.project.name==='iphone-webkit'?devices['iPhone 13']:testInfo.project.name==='mobile-chromium'?devices['Pixel 5']:{};
  const context=await browser.newContext({...device,baseURL:base,viewport:{width:390,height:844},reducedMotion:'reduce',serviceWorkers:'block'});
  const page=await context.newPage();
  const peer=await request.newContext({baseURL:base,extraHTTPHeaders:{'X-PubChat-Device-ID':randomUUID()}});
  const callerContext=await browser.newContext({baseURL:base,serviceWorkers:'block'});
  const callerPage=await callerContext.newPage();
  const callUid=randomUUID();
  try {
    const csrf=await peer.get('/api/csrf/get');expect(csrf.ok()).toBe(true);
    const token=(await csrf.json()).csrf_token;
    const reg=await peer.post('/api/identity/v2/register',{headers:{'X-CSRF-Token':token},data:{handle:prefix+'caller',display_name:'Тестовый собеседник',password}});
    expect(reg.status(),await reg.text()).toBe(201);
    const body=await reg.json(), peerHeaders={'X-CSRF-Token':token,Authorization:`Bearer ${body.access_token}`};
    const privacy=await peer.patch('/api/identity/v2/privacy',{headers:peerHeaders,data:{dm_policy:'everyone'}});expect(privacy.ok()).toBe(true);
    const ticket=await peer.post('/api/realtime/v2/tickets',{headers:peerHeaders,data:{target:'messenger'}});expect(ticket.status(),await ticket.text()).toBe(201);
    await callerPage.goto('/login');
    await callerPage.evaluate(({url,ticket})=>{
      const socket=new WebSocket(url),events=[];window.__callContrastPeer={socket,events};
      socket.addEventListener('open',()=>socket.send(JSON.stringify({type:'auth',ticket})));
      socket.addEventListener('message',event=>{const data=JSON.parse(event.data);if(data.type==='ping')socket.send(JSON.stringify({type:'pong'}));else events.push(data);});
    },{url:base.replace(/^http/,'ws')+'/api/ws/v2/calls',ticket:(await ticket.json()).ticket});
    const readEvents=()=>callerPage.evaluate(()=>window.__callContrastPeer.events);
    await expect.poll(async()=> (await readEvents()).some(e=>e.type==='realtime_ready')).toBe(true);
    const callReady=new Promise(resolve=>page.on('websocket',socket=>{
      if(socket.url().includes('/api/ws/v2/calls'))socket.on('framereceived',({payload})=>{try{if(JSON.parse(payload).type==='realtime_ready')resolve();}catch{}});
    }));
    await page.goto('/registration');
    await page.getByLabel('Как вас называть?').fill('Контраст звонка');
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
    await page.evaluate(()=>{
      const canvas=document.createElement('canvas');canvas.width=64;canvas.height=64;
      const ctx=canvas.getContext('2d');let value=255;
      const paint=()=>{ctx.fillStyle=`rgb(${value},${value},${value})`;ctx.fillRect(0,0,64,64);};paint();
      const stream=canvas.captureStream(10), timer=setInterval(paint,100);
      const local=new MediaStream();let connection;
      Object.defineProperty(navigator.mediaDevices,'getUserMedia',{configurable:true,value:async()=>local});
      class SyntheticVisualPeer {
        constructor(){connection=this;this.connectionState='new';}
        addTrack(){}
        async setRemoteDescription(description){this.remoteDescription=description;}
        async createAnswer(){return {type:'answer',sdp:'v=0\r\ns=synthetic visual boundary only\r\n'};}
        async setLocalDescription(description){this.localDescription=description;}
        close(){clearInterval(timer);stream.getTracks().forEach(track=>track.stop());this.connectionState='closed';}
      }
      Object.defineProperty(window,'RTCPeerConnection',{configurable:true,value:SyntheticVisualPeer});
      window.__callVisualFixture={setFrame(next){value=next;paint();},activate(){connection.ontrack({streams:[stream]});connection.connectionState='connected';connection.onconnectionstatechange();}};
    });
    await callerPage.evaluate(({uid,callUid})=>window.__callContrastPeer.socket.send(JSON.stringify({action:'call_offer',target_uid:uid,call_uid:callUid,mode:'video',sdp:{type:'offer',sdp:'v=0\r\ns=synthetic visual boundary only\r\n'}})),{uid,callUid});
    const modal=page.getByRole('dialog',{name:/звонок/i});
    await expect(modal).toBeVisible();
    await modal.getByRole('button',{name:'Принять'}).click();
    await expect.poll(async()=> (await readEvents()).some(e=>e.call_uid===callUid&&e.signal_type==='call_answer')).toBe(true);
    await page.evaluate(()=>window.__callVisualFixture.activate());
    await expect(modal.getByText('На связи',{exact:true})).toBeVisible();
    const video=modal.locator('.call-video__remote');await expect(video).toBeVisible();
    // Playback is explicitly driven for this visual fixture, not an autoplay test.
    await video.evaluate(el=>el.play());
    const panel=modal.locator('.call-actions');
    // Read the actual composited video pixel away from the copy, controls and preview.
    // WebKit can paint a MediaStream correctly while canvas drawImage(video) readback
    // returns transparent/black. Capture the displayed pixel in every browser instead.
    const framePixel=async()=>{
      const box=await video.boundingBox();if(!box)return null;
      const png=await page.screenshot({clip:{x:Math.floor(box.x+box.width*.25),y:Math.floor(box.y+box.height*.25),width:1,height:1},scale:'css'});
      return page.evaluate(async data=>{const img=new Image();img.src=`data:image/png;base64,${data}`;await img.decode();const c=document.createElement('canvas');c.width=c.height=1;const ctx=c.getContext('2d');ctx.drawImage(img,0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3);},png.toString('base64'));
    };
    const contrastAt=frame=>panel.evaluate((el,frame)=>{
      const color=v=>v.match(/[\d.]+/g).map(Number);
      const composite=(fg,bg)=>{const a=fg[3]??1;return fg.slice(0,3).map((v,i)=>v*a+bg[i]*(1-a));};
      const luminance=rgb=>rgb.reduce((sum,v,i)=>{const n=v/255;return sum+[.2126,.7152,.0722][i]*(n<=.04045?n/12.92:((n+.055)/1.055)**2.4);},0);
      const ratio=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
      const background=color(getComputedStyle(el).backgroundColor), panelPixel=composite(background,frame);
      const copy=el.closest('.call-card').querySelector('.call-copy'), copyStyle=getComputedStyle(copy);
      const copyBackground=color(copyStyle.backgroundColor), copyPixel=composite(copyBackground,frame);
      const copyLabels=[...copy.querySelectorAll('.call-state,h2,p,.call-security strong,.call-security small')].map(label=>{
        const ancestry=[];for(let current=label;current!==copy;current=current.parentElement)ancestry.unshift(current);
        const bg=ancestry.reduce((pixel,current)=>composite(color(getComputedStyle(current).backgroundColor),pixel),copyPixel);
        return {text:label.textContent.trim(),ratio:ratio(composite(color(getComputedStyle(label).color),bg),bg)};
      });
      return {alpha:background[3]??1,copyAlpha:copyBackground[3]??1,copyGradient:copyStyle.backgroundImage,copyLabels,labels:[...el.querySelectorAll('button')].map(button=>{const span=button.lastElementChild,b=button.getBoundingClientRect();const bg=composite(color(getComputedStyle(button).backgroundColor),panelPixel);return {text:span.textContent.trim(),ratio:ratio(composite(color(getComputedStyle(span).color),bg),bg),width:b.width,height:b.height,bottom:b.bottom};}),scrollWidth:document.documentElement.scrollWidth};
    },frame);
    const mute=modal.getByRole('button',{name:'Выключить микрофон'}),camera=modal.getByRole('button',{name:'Выключить камеру'});
    await mute.click();await camera.click();
    const muted=modal.getByRole('button',{name:'Включить микрофон'}),cameraOff=modal.getByRole('button',{name:'Включить камеру'});
    await expect(muted).toHaveAttribute('aria-pressed','true');await expect(cameraOff).toHaveAttribute('aria-pressed','true');
    const errors=[];
    for(const theme of ['light','dark']){
      // Change the test theme programmatically; normal background interaction remains inert.
      if(theme==='dark')await page.locator('[aria-label="Включить тёмную тему"]').evaluate(el=>el.click());
      await expect(page.locator('html')).toHaveClass(new RegExp(`${theme}-theme`));
      for(const width of ['iphone-webkit','mobile-chromium'].includes(testInfo.project.name)?[320,390,430]:[320,390,1440]){
        await page.setViewportSize({width,height:844});
        for(const value of [255,0]){
          await page.evaluate(value=>window.__callVisualFixture.setFrame(value),value);
          let renderedPixel;
          await expect.poll(async()=>{renderedPixel=await framePixel();return Boolean(renderedPixel&&renderedPixel.every(channel=>Math.abs(channel-value)<=10));}).toBe(true);
          const measured=await contrastAt(renderedPixel);
          console.log('CALL_VIDEO_CONTRAST',JSON.stringify({theme,width,frame:value,...measured}));
          if(measured.alpha!==1||measured.copyAlpha!==1||measured.copyGradient!=='none'||[...measured.labels,...measured.copyLabels].some(label=>label.ratio<4.5))errors.push({theme,width,frame:value,labels:[...measured.labels,...measured.copyLabels].map(({text,ratio})=>({text,ratio}))});
          expect(measured.copyLabels.length).toBe(5);
          expect(measured.scrollWidth).toBeLessThanOrEqual(width+1);
          expect(measured.labels.length).toBe(4);
          expect(measured.labels.every(b=>b.width>=44&&b.height>=44&&b.bottom<=844)).toBe(true);
          await page.keyboard.press('Escape');await expect(modal).toBeVisible();
        }
      }
    }
    expect(errors,'All labels must retain WCAG 4.5:1 on an opaque panel over both actual frames').toEqual([]);
    await expect(muted.locator('span').last()).toHaveText('Микрофон');
    await expect(cameraOff.locator('span').last()).toHaveText('Камера');
    await muted.click();await cameraOff.click();
    await expect(mute).toHaveAttribute('aria-pressed','false');await expect(camera).toHaveAttribute('aria-pressed','false');
    await modal.getByRole('button',{name:'Завершить звонок'}).click();
    await expect.poll(async()=> (await readEvents()).some(e=>e.call_uid===callUid&&e.signal_type==='call_end')).toBe(true);
    await expect(modal.getByText('Звонок завершён')).toBeVisible();
    await modal.getByRole('button',{name:'Закрыть'}).click();await expect(modal).toBeHidden();
  } finally{await callerContext.close();await peer.dispose();await context.close();}
});
