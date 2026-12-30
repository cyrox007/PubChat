import { test, expect, devices } from '@playwright/test';

// Genuine same-origin server WebSocket, PostgreSQL and Redis; the proxy only
// drops inbound frames on the original connections. It does not counterfeit
// ready, tickets or ACKs, and does not signal native error/close to the client.
test('silent OPEN room and messenger recover with fresh tickets and retain drafts', async ({browser}, testInfo) => {
  test.setTimeout(180000);
  const baseURL=process.env.PUBCHAT_BROWSER_BASE_URL || 'http://127.0.0.1:4173';
  expect(['localhost','127.0.0.1']).toContain(new URL(baseURL).hostname);
  const context=await browser.newContext({baseURL,...(testInfo.project.name==='webkit'?devices['iPhone 13']:{})});
  const page=await context.newPage();
  const connections={chat:[],messenger:[]};
  const armedRecords={chat:null,messenger:null};
  const tickets={chat:0,messenger:0};
  page.on('response', response=>{
    if(response.status()!==201 || !response.url().endsWith('/realtime/v2/tickets') || response.request().method()!=='POST')return;
    const target=response.request().postDataJSON()?.target;
    if(target==='room')tickets.chat++;else if(target==='messenger')tickets.messenger++;
  });
  await page.routeWebSocket(/\/api\/ws\/v2\/(?:rooms\/[^/]+|messenger)$/, route=>{
    const target=route.url().includes('/rooms/')?'chat':'messenger';
    const list=connections[target],record={acks:0,probes:0,dropped:0,ready:false};
    list.push(record);
    const server=route.connectToServer();
    route.onMessage(message=>{
      try {const data=JSON.parse(message);if(data.type==='heartbeat'&&Number.isInteger(data.heartbeat_id))record.probes++;}catch{}
      server.send(message);
    });
    server.onMessage(message=>{
      try {
        const data=JSON.parse(message);
        if(data.type==='realtime_ready')record.ready=data.heartbeat_ack===true;
        if(data.type==='heartbeat_ack'){
          record.acks++;
          if(armedRecords[target]===record)record.dropped++;
        }
      }catch{}
      if(armedRecords[target]!==record)route.send(message);
    });
  });
  try {
    const handle='pwbeat'+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
    await page.goto('/registration');
    // Dismiss existing install suggestion where present; no fake native PWA.
    const dismiss=page.getByRole('button',{name:'Не сейчас',exact:true});
    if(await dismiss.isVisible())await dismiss.click();
    await page.getByLabel('Как вас называть?').fill('Heartbeat fixture');
    await page.getByLabel('Уникальный адрес').fill(handle);
    await page.getByRole('button',{name:'Продолжить'}).click();
    await page.getByLabel('Пароль',{exact:true}).fill('BrowserGate-2026!');
    await page.getByLabel('Повторите пароль').fill('BrowserGate-2026!');
    await page.getByRole('button',{name:'Войти в PubChat'}).click();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('button',{name:'Создать пространство'}).first().click();
    await page.getByLabel('Название').fill('Heartbeat fixture '+handle);
    await page.getByRole('dialog',{name:'Создать пространство'}).getByRole('button',{name:'Создать пространство'}).click();
    await expect(page).toHaveURL(/\/spaces\/[^/]+$/);
    const input=page.getByPlaceholder('Сообщение',{exact:true});
    await expect(input).toBeEnabled({timeout:30000});
    await input.fill('Silent connection draft');
    // App bootstrap can replace an early connection; wait for the *current*
    // connection to prove stable with two real ACKs. Repeated churn cannot
    // satisfy this test, because each replacement starts with zero ACKs.
    const activeReady=async()=>page.evaluate(()=>{
      const state=document.querySelector('#app').__vue_app__.config.globalProperties.$store.state;
      return ['chat','messenger'].map(target=>({state:state[target].connectionState,open:state[target].socket?.readyState===1}));
    });
    try {
      await expect.poll(async()=>['chat','messenger'].every(target=>connections[target].at(-1)?.ready&&connections[target].at(-1).acks>=2)
        &&(await activeReady()).every(channel=>channel.state==='connected'&&channel.open),{timeout:75000}).toBe(true);
    } catch(error) {
      console.log('HEARTBEAT_BASELINE_DIAGNOSTIC',JSON.stringify({connections,tickets,active:await activeReady()}));
      throw error;
    }
    // Synthetic unconfirmed rows exercise real store transitions without
    // manufacturing any actual send or transaction in production.
    await page.evaluate(()=>{
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      window.__heartbeatOld={chat:store.state.chat.socket,messenger:store.state.messenger.socket};
      const row={frontId:'heartbeat-pending-fixture',content:'Unconfirmed fixture',content_type:'text',status:'sending',uid:null,sender:{uid:store.getters.getUser.uid},isCurrentUser:true,created_at:new Date().toISOString()};
      store.commit('chat/addMessage',row);
      store.commit('messenger/ADD_MESSAGE',{userId:'heartbeat-fixture-peer',message:{...row}});
    });
    const before={...tickets};
    const beforeCount={chat:connections.chat.length,messenger:connections.messenger.length};
    for(const target of ['chat','messenger'])armedRecords[target]=connections[target].at(-1);
    console.log('HEARTBEAT_ESTABLISHED_BASELINE',JSON.stringify({connections:beforeCount,tickets:before}));
    await expect.poll(()=>['chat','messenger'].every(target=>armedRecords[target].dropped>=1),{timeout:40000}).toBe(true);
    // The old native sockets are OPEN after a real dropped reply; browser
    // receives neither close/error nor the application acknowledgement.
    expect(await page.evaluate(()=>Object.values(window.__heartbeatOld).map(socket=>socket.readyState))).toEqual([1,1]);
    await expect.poll(()=>['chat','messenger'].every(target=>connections[target][beforeCount[target]]?.ready&&connections[target][beforeCount[target]].acks>=1),{timeout:120000}).toBe(true);
    const result=await page.evaluate(()=>{
      const store=document.querySelector('#app').__vue_app__.config.globalProperties.$store;
      return {
        states:[store.state.chat.connectionState,store.state.messenger.connectionState],
        replaced: ['chat','messenger'].every(target=>store.state[target].socket!==window.__heartbeatOld[target]),
        statuses:[store.state.chat.messages.find(row=>row.frontId==='heartbeat-pending-fixture')?.status,store.state.messenger.conversations['heartbeat-fixture-peer'][0].status],
      };
    });
    expect(result).toEqual({states:['connected','connected'],replaced:true,statuses:['uncertain','uncertain']});
    await expect(input).toHaveValue('Silent connection draft');
    for(const target of ['chat','messenger']){
      expect(connections[target]).toHaveLength(beforeCount[target]+1);
      expect(armedRecords[target].dropped).toBeGreaterThanOrEqual(2);
      expect(tickets[target]).toBe(before[target]+1);
    }
    console.log('REALTIME_HEARTBEAT_ACK_FIXTURE',JSON.stringify({chat:connections.chat.map(({probes,acks,dropped})=>({probes,acks,dropped})),messenger:connections.messenger.map(({probes,acks,dropped})=>({probes,acks,dropped}))}));
  } finally {await context.close();}
});
