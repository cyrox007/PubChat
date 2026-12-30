import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const jobs = new Map();
let now = 0, id = 0;
Date.now = () => now;
globalThis.setTimeout = (fn, ms) => { jobs.set(++id, { fn, ms, repeat: false }); return id; };
globalThis.setInterval = (fn, ms) => { jobs.set(++id, { fn, ms, repeat: true }); return id; };
globalThis.clearTimeout = globalThis.clearInterval = key => jobs.delete(key);
globalThis.WebSocket = { CONNECTING: 0, OPEN: 1 };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true } });
globalThis.document = { visibilityState: 'visible' };

for (const name of ['chat', 'messenger'].filter(name => !process.env.REALTIME_TEST_STORE || process.env.REALTIME_TEST_STORE === name)) {
    const room = name === 'chat';
    const connect = room ? 'connectSocket' : 'connectMessenger';
    const disconnect = room ? 'disconnectSocket' : 'disconnectMessenger';
    const tickets = [], sockets = [];
    globalThis.__realtime = {
        async prepareSocket() {
            const ticket = String(tickets.length + 1);
            tickets.push(ticket);
            const socket = {
                readyState: 1, closed: 0, sent: [],
                send(frame) { this.sent.push(JSON.parse(frame)); },
                close() { this.closed++; }, // Deliberately never emits close.
            };
            sockets.push(socket);
            return { socket, ticket };
        },
    };
    const source = readFileSync(new URL('../src/stores/' + name + '.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?\s*/gm, '');
    const { default: module } = await import('data:text/javascript;base64,' +
        Buffer.from('const RealtimeService=globalThis.__realtime;\n' + source).toString('base64'));
    const state = structuredClone(module.state);
    const ctx = {
        state, commit: (key, value) => module.mutations[key](state, value),
        dispatch: (key, value) => ['scheduleReconnect', connect].includes(key)
            ? module.actions[key](ctx, value) : undefined,
    };
    const ready = (socket, ack = false) => {
        socket.onopen();
        socket.onmessage({ data: JSON.stringify({ type: 'realtime_ready', heartbeat_seconds: 25, ...(ack ? {heartbeat_ack:true} : {}) }) });
    };
    const fresh = async () => {
        const retry = [...jobs.entries()].find(([, v]) => !v.repeat && v.ms >= 1000 && v.ms < 1400);
        assert.ok(retry, 'use existing bounded reconnect backoff');
        jobs.delete(retry[0]);
        await retry[1].fn();
    };
    await module.actions[connect](ctx, room ? 'test-room' : undefined);
    ready(sockets[0]);
    const oldBeat = [...jobs.values()].find(x => x.repeat).fn;
    now += 25000; oldBeat();
    now += 25000; oldBeat();
    assert.equal(sockets[0].closed, 0, 'unacknowledged normal heartbeat is not a failure');
    assert.equal(sockets[0].sent.filter(x => x.type === 'heartbeat').length, 2);
    sockets[0].onerror();
    assert.equal(state.socket, null);
    assert.equal(sockets[0].closed, 1);
    sockets[0].onmessage({ data: JSON.stringify({ type: 'realtime_ready' }) });
    sockets[0].onclose({ code: 1000 });
    oldBeat();
    assert.equal(state.isConnected, false, 'old generation must not become ready again');
    assert.equal(jobs.size, 1, 'stale callbacks must not schedule duplicate retries');
    await fresh();
    ready(sockets[1]);
    assert.deepEqual(tickets, ['1', '2']);
    assert.equal(sockets[1].sent[0].ticket, '2');
    const wakeBeat = [...jobs.values()].find(x => x.repeat).fn;
    now += 71000;
    wakeBeat(); // No pageshow or visibilitychange is delivered.
    assert.equal(state.socket, null, 'drift must recover a missed foreground event');
    await fresh();
    ready(sockets[2]);
    assert.equal(sockets[2].sent[0].ticket, '3');
    const ended = [...jobs.values()].find(x => x.repeat).fn;
    await module.actions[disconnect](ctx);
    now += 71000;
    ended(); sockets[2].onerror();
    assert.equal(jobs.size, 0, 'logout does not resurrect a different session');
    assert.equal(tickets.length, 3);

    const codes = room ? [4001, 4003, 1008] : [4003, 1008];
    const beat = () => [...jobs.values()].find(x => x.repeat).fn;
    for (const trigger of ['closing', 'error']) {
        for (const code of codes) {
            await module.actions[connect](ctx, room ? 'test-room' : undefined);
            const retired = sockets.at(-1);
            ready(retired);
            const ticketCount = tickets.length;
            if (trigger === 'closing') {
                retired.readyState = 2; // WebSocket.CLOSING, no close delivered yet.
                now += 25000; beat()();
            } else retired.onerror();
            const scheduled = [...jobs.values()].find(x => !x.repeat);
            assert.ok(scheduled, 'interval/error should schedule recovery');
            retired.onclose({code, reason: 'Policy restriction'});
            assert.equal(state.connectionState, 'restricted', name + ' ' + trigger + ': terminal ' + code);
            assert.equal(jobs.size, 0, 'retired terminal close cancels pending retry');
            // A callback already queued before clearTimeout must also be harmless.
            await scheduled.fn();
            await module.actions.reconnectIfNeeded(ctx);
            assert.equal(tickets.length, ticketCount, 'restriction cannot request a fresh ticket');
            await module.actions[disconnect](ctx);
        }
    }
    await module.actions[connect](ctx, room ? 'test-room' : undefined);
    const retired = sockets.at(-1);
    ready(retired);
    retired.onerror();
    await fresh();
    const replacement = sockets.at(-1);
    for (const code of codes) retired.onclose({code, reason: 'Old socket during replacement'});
    assert.equal(state.socket, replacement, 'old terminal close must not interrupt a new handshake');
    ready(replacement);
    for (const code of codes) retired.onclose({code, reason: 'Old socket'});
    assert.equal(state.socket, replacement, 'old terminal close after replacement must be ignored');
    assert.equal(state.connectionState, 'connected');
    await module.actions[disconnect](ctx);
    // Negotiated application heartbeat: native OPEN and regular timers alone
    // are not proof of a live server path. Old/duplicate ACKs cannot postpone.
    await module.actions[connect](ctx, room ? 'test-room' : undefined);
    const silent = sockets.at(-1);
    ready(silent,true);
    const ackTimer=beat();
    now+=25000;ackTimer();
    assert.equal(silent.sent.at(-1).heartbeat_id,1);
    silent.onmessage({data:JSON.stringify({type:'heartbeat_ack',heartbeat_id:1})});
    now+=25000;ackTimer();assert.equal(silent.sent.at(-1).heartbeat_id,2);
    silent.onmessage({data:JSON.stringify({type:'heartbeat_ack',heartbeat_id:1})});
    now+=25000;ackTimer();assert.equal(silent.sent.at(-1).heartbeat_id,3);
    silent.onmessage({data:JSON.stringify({type:'heartbeat_ack',heartbeat_id:1})});
    assert.equal(silent.closed,0,'two periods without matching ACK still below grace');
    now+=25000;ackTimer();
    assert.equal(silent.readyState,1);assert.equal(silent.closed,1);
    assert.equal(state.socket,null);assert.equal(jobs.size,1,'one reconnect for silent OPEN socket');
    silent.onmessage({data:JSON.stringify({type:'heartbeat_ack',heartbeat_id:3})});
    ackTimer();assert.equal(jobs.size,1,'retired ACK/timer cannot affect recovery');
    await fresh();const recovered=sockets.at(-1);ready(recovered,true);
    for(let i=0;i<5;i++){
      now+=25000;beat()();const probe=recovered.sent.at(-1);
      recovered.onmessage({data:JSON.stringify({type:'heartbeat_ack',heartbeat_id:probe.heartbeat_id})});
    }
    assert.equal(recovered.closed,0,'healthy negotiated heartbeat does not churn');
    // Hidden throttling/blackhole cannot cause background-only reconnect.
    globalThis.document.visibilityState='hidden';
    for(let i=0;i<4;i++){now+=25000;beat()();}
    assert.equal(recovered.closed,0);
    globalThis.document.visibilityState='visible';now+=25000;beat()();
    assert.equal(recovered.closed,1,'foreground observes stale ACK');
    const queued=[...jobs.values()].find(x=>!x.repeat);
    recovered.onclose({code:4003,reason:'terminal'});
    await queued.fn();assert.equal(state.connectionState,'restricted');assert.equal(jobs.size,0);
    await module.actions[disconnect](ctx);
    for (const code of codes) retired.onclose({code});
    assert.equal(state.connectionState, 'idle', 'old restriction must not cross logout');
    assert.equal(jobs.size, 0);
}
console.log('Room and Messenger: error without close, fresh tickets, missed wake, legacy/negotiated heartbeat, silent OPEN, hidden/resume, late terminal closes, stale callbacks and logout OK');

