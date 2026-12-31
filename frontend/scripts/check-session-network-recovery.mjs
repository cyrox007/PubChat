import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const storage = new Map();
globalThis.localStorage = { getItem: key=>storage.get(key) ?? null, setItem:(key,value)=>storage.set(key,value), removeItem:key=>storage.delete(key) };
const events=[];globalThis.window={dispatchEvent:event=>events.push(event.type)};
let responseError, refreshFailure, refreshCalls=0;
const api=()=>{}; api.interceptors={request:{use(){}},response:{use(ok,fail){responseError=fail;}}};
globalThis.__axios={create:options=>{assert.equal(options.timeout,15000);return api;},get:async(url,options)=>{assert.equal(options.timeout,5000);return {data:{csrf_token:'test'}};},post:async(url,data,options)=>{refreshCalls++;assert.equal(options.timeout,10000);throw refreshFailure;}};
globalThis.__store={commit(){},dispatch(){}};
let source=readFileSync(new URL('../src/API/index.js',import.meta.url),'utf8').replace(/^import .*;$/gm,'').replace('import.meta.env.VITE_API_BASE_URL','undefined');
source='const axios=globalThis.__axios;const store=globalThis.__store;const getAccessToken=()=>null;const setAccessToken=()=>{};const clearAccessToken=()=>{};const AUTH_DEVICE_HEADER="X-Test-Device";const getAuthDeviceId=()=>"test";\n'+source;
await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
for(const status of [undefined,500,401]){
 storage.set('auth','true');events.length=0;
 refreshFailure=status?{response:{status}}:new Error('network timeout');
 await responseError({config:{url:'/identity/v2/me'},response:{status:401}}).catch(()=>{});
 assert.equal(storage.has('auth'),status!==401,'only definitive 401 revokes local session');
 assert.equal(events.includes('pubchat:session-expired'),status===401);
}
const before=refreshCalls;
await responseError({config:{url:'/identity/v2/login'},response:{status:401}}).catch(()=>{});
assert.equal(refreshCalls,before,'bad login must not start refresh or revoke another session');
let resolvePush;
globalThis.__dropPush=()=>new Promise(resolve=>{resolvePush=resolve;});
source=readFileSync(new URL('../src/stores/user.js',import.meta.url),'utf8').replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?/gm,'');
source='const CSRFService={};const UsersServices={};const AuthService={};const clearAccessToken=()=>{};const setAccessToken=()=>{};const detachWebPushDeviceBeforeLogout=async()=>{};const dropLocalWebPushSubscription=globalThis.__dropPush;\n'+source;
const {default:user}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
const state={auth:true,user:{uid:'test'},identity:{account:{uid:'test'}}};
const pending=user.actions.clearUser({commit:(key,value)=>user.mutations[key](state,value)});
assert.equal(state.auth,false);assert.equal(state.user,null);assert.equal(state.identity,null);
resolvePush();await pending;
console.log('Network/5xx preserve session; 401 expires; login bypass and synchronous identity cleanup: OK');

// Exercise the real scoped authorization guard and interceptor, with controlled
// async boundaries. These fixtures never use production tokens or data.
const session=await import('../src/API/session.js');
const jwt=(sub,sid,jti='one')=>`x.${Buffer.from(JSON.stringify({type:'access',sub,sid,jti})).toString('base64url')}.x`;
const a=jwt('synthetic-a','sid-a'),aRotated=jwt('synthetic-a','sid-a','two'),aNew=jwt('synthetic-a','sid-a-new'),b=jwt('synthetic-b','sid-b');
const login=token=>{session.clearAccessToken();session.setAccessToken(token);};
let guardedRequest,guardedResponse,guardedSuccess,csrfSource,refreshSource;
const sent=[],refreshSignals=[];let refreshAttempts=0,restricted=0;
const guardedApi=async config=>{const prepared=await guardedRequest(config);sent.push(prepared);return {config:prepared,data:{}};};
guardedApi.interceptors={request:{use(fn){guardedRequest=fn;}},response:{use(ok,fail){guardedSuccess=ok;guardedResponse=fail;}}};
class CanceledError extends Error{constructor(message){super(message);this.code='ERR_CANCELED';}}
globalThis.__guardedAxios={CanceledError,create:()=>guardedApi,get:()=>csrfSource(),post:async(url,data,options)=>{refreshAttempts++;refreshSignals.push(options.signal);return refreshSource();}};
globalThis.__guardedStore={commit(){restricted++;},dispatch(){}};
globalThis.__guardedSession=session;
let guardedSource=readFileSync(new URL('../src/API/index.js',import.meta.url),'utf8').replace(/^import .*;$/gm,'').replace('import.meta.env.VITE_API_BASE_URL','undefined');
guardedSource='const axios=globalThis.__guardedAxios;const store=globalThis.__guardedStore;const {getAccessToken,setAccessToken,clearAccessToken,isSessionMutationContextCurrent,getSessionMutationAbortSignal}=globalThis.__guardedSession;const AUTH_DEVICE_HEADER="X-Test-Device";const getAuthDeviceId=()=>"test";\n'+guardedSource;
const guardedModule=await import('data:text/javascript;base64,'+Buffer.from(guardedSource).toString('base64'));
const config=()=>({url:'/identity/v2/sessions/revoke-others',method:'post',headers:{},sessionMutationContext:session.captureSessionMutationContext()});
const reject=(request,status=401,detail)=>guardedResponse({config:request,response:{status,data:{detail}}});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const csrfOk=()=>Promise.resolve({data:{csrf_token:'synthetic-csrf'}});
const refreshOk=token=>()=>Promise.resolve({data:{access_token:token}});
const canceled={code:'ERR_CANCELED'};
csrfSource=csrfOk;refreshSource=refreshOk(aRotated);

// All three methods capture the context synchronously before Axios begins.
const captured=[];
globalThis.__captureService={delete:(url,options)=>captured.push({url,options}),post:(url,body,options)=>captured.push({url,options}),get:(url,options)=>captured.push({url,options})};
let authSource=readFileSync(new URL('../src/API/AuthService.js',import.meta.url),'utf8').replace(/^import .*;$/gm,'');
authSource='const $api=globalThis.__captureService;const {captureSessionMutationContext}=globalThis.__guardedSession;\n'+authSource;
const {default:BoundAuth}=await import('data:text/javascript;base64,'+Buffer.from(authSource).toString('base64'));
login(a);await BoundAuth.revokeSession('synthetic-target');await BoundAuth.revokeDevice('synthetic-device');await BoundAuth.revokeOtherSessions();
assert.equal(captured.length,3);assert.ok(captured.every(x=>session.isSessionMutationContextCurrent(x.options.sessionMutationContext)));
login(aNew);assert.ok(captured.every(x=>!session.isSessionMutationContextCurrent(x.options.sessionMutationContext)));
await BoundAuth.sessions();assert.equal(captured.at(-1).options,undefined);
login(a);const beforeLogout=session.captureSessionMutationContext(),logoutSignal=session.getSessionMutationAbortSignal();
session.invalidateSessionMutationContext();assert.equal(logoutSignal.aborted,true);assert.equal(session.isSessionMutationContextCurrent(beforeLogout),false);
session.setAccessToken(aRotated);assert.equal(session.isSessionMutationContextCurrent(beforeLogout),false);

// Late 401, CSRF failure, account restriction and even an old success must
// not act in a different login (including a new sid for the same Account).
for(const next of [b,aNew,a]){
  login(a);const old=config();login(next);const before=refreshAttempts,actions=sent.length;
  await assert.rejects(reject(old),canceled);
  await assert.rejects(reject(old,403,'CSRF failure'),canceled);
  await assert.rejects(reject(old,403,{error_type:'account_access_restricted'}),canceled);
  assert.throws(()=>guardedSuccess({config:old,data:{}}),canceled);
  assert.equal(refreshAttempts,before);assert.equal(sent.length,actions);assert.equal(restricted,0);assert.equal(session.getAccessToken(),next);
}

// CSRF bootstrap/403 retry is asynchronous; do not dispatch under new auth.
login(a);const original=config(),csrfWait=deferred();guardedModule.clearCsrfToken();csrfSource=()=>csrfWait.promise;
const prepared=guardedRequest(original);login(b);csrfWait.resolve({data:{csrf_token:'synthetic-csrf'}});await assert.rejects(prepared,canceled);
login(a);const csrfRetry=config(),csrfRetryWait=deferred();csrfSource=()=>csrfRetryWait.promise;
const retrying=reject(csrfRetry,403,'CSRF failure');login(b);csrfRetryWait.resolve({data:{csrf_token:'synthetic-csrf'}});await assert.rejects(retrying,canceled);

// Same-session rotation and legitimate CSRF retry still proceed.
login(a);csrfSource=csrfOk;refreshSource=refreshOk(aRotated);const valid=config();const start=sent.length,beforeValid=refreshAttempts;
await reject(valid);assert.equal(refreshAttempts,beforeValid+1);assert.equal(sent.length,start+1);assert.equal(session.getAccessToken(),aRotated);assert.ok(session.isSessionMutationContextCurrent(valid.sessionMutationContext));
await reject(config(),403,'CSRF failure');assert.equal(sent.length,start+2);assert.equal(refreshAttempts,beforeValid+1);

// A successful refresh response for another sid must not install its token
// or replay the dangerous request, even without a local logout notification.
login(a);refreshSource=refreshOk(aNew);const mismatch=config(),beforeMismatch=sent.length;
await assert.rejects(reject(mismatch),canceled);assert.equal(session.getAccessToken(),a);assert.equal(sent.length,beforeMismatch);

// Refresh already underway: invalidate abort signal, ignore late success
// and do not expire the replacement login even if transport ignores abort.
login(a);const late=config(),lateRefresh=deferred(),started=deferred();refreshSource=()=>{started.resolve();return lateRefresh.promise;};
const pendingRetry=reject(late);await started.promise;const signal=refreshSignals.at(-1),beforeLate=sent.length;assert.equal(signal.aborted,false);
login(b);assert.equal(signal.aborted,true);lateRefresh.resolve({data:{access_token:aRotated}});await assert.rejects(pendingRetry,canceled);assert.equal(session.getAccessToken(),b);assert.equal(sent.length,beforeLate);
login(a);const lateFailure=deferred(),failureStarted=deferred();refreshSource=()=>{failureStarted.resolve();return lateFailure.promise;};
const pendingFailure=reject(config());await failureStarted.promise;login(b);events.length=0;storage.set('auth','true');lateFailure.reject({response:{status:401}});
await assert.rejects(pendingFailure,canceled);assert.equal(session.getAccessToken(),b);assert.equal(storage.has('auth'),true);assert.equal(events.includes('pubchat:session-expired'),false);

// A session-management request waiting behind the existing shared refresh
// queue must also be rejected after the authorization context changes.
login(a);const queued=config(),shared=deferred(),sharedStarted=deferred();refreshSource=()=>{sharedStarted.resolve();return shared.promise;};
const unguarded=reject({url:'/identity/v2/me',method:'get',headers:{}});await sharedStarted.promise;
const queuedResult=reject(queued).catch(error=>error);const beforeShared=sent.length;login(b);shared.resolve({data:{access_token:b}});
await unguarded;assert.equal((await queuedResult).code,'ERR_CANCELED');assert.equal(sent.length,beforeShared+1);assert.equal(sent.at(-1).method,'get');assert.equal(session.getAccessToken(),b);

// A real terminal refresh failure in the current bound session is not
// swallowed: preserve the old expiration behavior, unlike stale failures.
login(a);events.length=0;storage.set('auth','true');refreshSource=()=>Promise.reject({response:{status:401}});
await assert.rejects(reject(config()),error=>error.response?.status===401);assert.equal(storage.has('auth'),false);assert.equal(session.getAccessToken(),null);assert.ok(events.includes('pubchat:session-expired'));
console.log('Scoped session mutation retries: capture, same-session refresh/CSRF, cross-Account and same-Account re-login, wrong sid, queued/in-flight and real terminal 401: OK');
