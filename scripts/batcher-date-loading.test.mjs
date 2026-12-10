import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { batcherOrderDateRange } from '../src/services/batcherOrderDate.mjs';
import { createTeamBatcherHandler } from '../server/team-batcher.mjs';

test('Pacific date bounds include winter, summer and both DST transitions', () => {
  for (const [date,start,end] of [
    ['2026-12-09','2026-12-09T08:00:00.000Z','2026-12-10T08:00:00.000Z'],
    ['2026-07-01','2026-07-01T07:00:00.000Z','2026-07-02T07:00:00.000Z'],
    ['2026-03-08','2026-03-08T08:00:00.000Z','2026-03-09T07:00:00.000Z'],
    ['2026-11-01','2026-11-01T07:00:00.000Z','2026-11-02T08:00:00.000Z'],
  ]) assert.deepEqual(batcherOrderDateRange(date),{start,end});
  for (const date of ['',undefined,null]) assert.equal(batcherOrderDateRange(date),null);
  for (const date of ['all','2026-02-30','2026-13-01','2026-00-01','12/09/2026',42]) assert.throws(()=>batcherOrderDateRange(date),/valid order date/);
});

async function clientModule(entry,mocks) {
  const result=await build({entryPoints:[entry],absWorkingDir:fileURLToPath(new URL('..',import.meta.url)),bundle:true,format:'esm',platform:'node',write:false,define:{'import.meta.env':'{}'},plugins:[{
    name:'isolated-service-boundaries',setup(b) {
      b.onResolve({filter:/.*/},args=>Object.hasOwn(mocks,args.path)?{path:args.path,namespace:'fixture'}:undefined);
      b.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:mocks[args.path],loader:'js'}));
    },
  }]});
  return import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].text).toString('base64'));
}

test('admin reads only the chosen day, paginates and never queries on startup',async()=>{
  const calls=[],hydrated=[];
  globalThis.__batcherDb={from(table) {
    assert.equal(table,'orders'); const call={}; calls.push(call);
    const q={select(){return q},in(){return q},gte(k,v){call.start=v;return q},lt(k,v){call.end=v;return q},order(){return q},range(a,b){call.range=[a,b];return q},abortSignal(signal){call.signal=signal;return q},then(resolve){
      const length=call.range[0]===0?250:1;
      return Promise.resolve({data:Array.from({length},(_,i)=>({id:String(call.range[0]+i),status:'paid',metadata:{}}))}).then(resolve);
    }};return q;
  }};
  globalThis.__batcherHydrate=async order=>{hydrated.push(order.id);return order;};
  const service=await clientModule('src/services/orderService.js',{
    './supabaseClient':'export const supabase=globalThis.__batcherDb,supabaseAdmin=supabase; export const getAdminAuthHeaders=()=>({});',
    './partnerOrders':'export const loadPartnerArtwork=(...args)=>globalThis.__batcherHydrate(...args); export const partnerOrderRequest=()=>{};',
  });
  assert.deepEqual(await service.fetchPaidOrdersForBatcher(),[]); assert.equal(calls.length,0);
  await assert.rejects(service.fetchPaidOrdersForBatcher('2026-02-30')); assert.equal(calls.length,0);
  const controller=new AbortController();
  assert.equal((await service.fetchPaidOrdersForBatcher('2026-12-09',{signal:controller.signal})).length,251);
  assert.deepEqual(calls.map(c=>c.range),[[0,249],[250,499]]); assert.equal(hydrated.length,251);
  for(const c of calls) {assert.equal(c.start,'2026-12-09T08:00:00.000Z');assert.equal(c.end,'2026-12-10T08:00:00.000Z');assert.equal(c.signal,controller.signal);}
  controller.abort(); await assert.rejects(service.fetchPaidOrdersForBatcher('2026-12-09',{signal:controller.signal}),{name:'AbortError'}); assert.equal(calls.length,2);
});

test('team client scopes every page and partner hydration to the selected date',async()=>{
  const calls=[],controller=new AbortController();
  globalThis.__batcherRequest=async(path,body,signal)=>{
    const params=new URL(path,'https://test.invalid').searchParams; calls.push({params,signal});
    if(params.has('order'))return {order:{id:params.get('order'),partnerArtwork:{ready:true}}};
    return params.get('offset')==='0'?{orders:[{id:'partner',metadata:{partnerCartId:'cart'}}],nextOffset:25}:{orders:[{id:'regular'}],nextOffset:null};
  };
  const service=await clientModule('src/services/teamBatcher.js',{'./dashboardAccess':'export const dashboardAccessRequest=(...args)=>globalThis.__batcherRequest(...args);'});
  assert.deepEqual(await service.fetchTeamBatcherOrders(''),[]); assert.equal(calls.length,0);
  const orders=await service.fetchTeamBatcherOrders('2026-12-09',{signal:controller.signal});
  assert.deepEqual(orders.map(o=>o.id),['partner','regular']);assert.equal(calls.length,3);
  for(const c of calls) {assert.equal(c.signal,controller.signal);if(!c.params.has('order'))assert.equal(c.params.get('date'),'2026-12-09');}
  controller.abort();await assert.rejects(service.fetchTeamBatcherOrders('2026-12-09',{signal:controller.signal}),{name:'AbortError'});assert.equal(calls.length,3);
});

function serverFixture({allowed=true,revoked=false}={}) {
  const calls=[];let authReads=0;
  const id='00000000-0000-4000-a000-000000000001';
  const order={id,status:'paid',payment_status:'paid',created_at:'2026-12-09T12:00:00Z',customer_name:'Fixture',quantity:1,metadata:{},card_data:[{frontUrl:'fixture/front.png'}]};
  const createClient=()=>({auth:{getUser:async()=>({data:{user:{id:'user',email:'fixture@example.com',email_confirmed_at:'2026-01-01'}}})},from(table){
    const call={table}; if(table==='orders')calls.push(call);
    const data=()=>table==='dashboard_admins'?(allowed&&!(revoked&&authReads++>0)?{user_id:'user'}:null):table==='dashboard_viewers'?null:call.id?order:Array.from({length:26},()=>order);
    const q={select(){return q},eq(k,v){if(k==='id')call.id=v;return q},is(){return q},in(){return q},gte(k,v){call.start=v;return q},lt(k,v){call.end=v;return q},order(){return q},range(a,b){call.range=[a,b];return q},maybeSingle:async()=>({data:data()}),then(resolve){return Promise.resolve({data:data()}).then(resolve)}};return q;
  }});
  const handler=createTeamBatcherHandler({createClient,env:{VITE_SUPABASE_URL:'https://test.invalid',VITE_SUPABASE_ANON_KEY:'anon',SUPABASE_SERVICE_ROLE_KEY:'server'},fetchImpl:()=>{throw new Error('Unexpected external call')}});
  return {calls,id,async request(query,headers={authorization:'Bearer session'}) {
    const response={setHeader(){},end(body){this.body=JSON.parse(body)}};
    await handler({method:'GET',url:'/api/team-batcher'+query,headers},response);return response;
  }};
}

test('team API rejects unscoped/invalid dates before reading artwork',async()=>{
  const f=serverFixture();
  for(const query of ['', '?offset=0','?date=2026-02-30','?date=2026-12-09&date=2026-12-08'])assert.equal((await f.request(query)).statusCode,400);
  assert.equal(f.calls.length,0);
});
test('team API keeps access checks and date-bounded pagination',async()=>{
  const f=serverFixture(),r=await f.request('?date=2026-12-09&offset=25');
  assert.equal(r.statusCode,200);assert.equal(r.body.orders.length,25);assert.equal(r.body.nextOffset,50);
  assert.deepEqual(f.calls[0],{table:'orders',start:'2026-12-09T08:00:00.000Z',end:'2026-12-10T08:00:00.000Z',range:[25,50]});
  const noAuth=serverFixture();assert.equal((await noAuth.request('?date=2026-12-09',{})).statusCode,401);assert.equal(noAuth.calls.length,0);
  const denied=serverFixture({allowed:false});assert.equal((await denied.request('?date=2026-12-09')).statusCode,403);assert.equal(denied.calls.length,0);
  assert.equal((await serverFixture({revoked:true}).request('?date=2026-12-09')).statusCode,403);
});
test('team order detail remains available without a date',async()=>{
  const f=serverFixture(),r=await f.request('?order='+f.id);
  assert.equal(r.statusCode,200);assert.equal(r.body.order.id,f.id);assert.match(r.body.order.card_data[0].frontUrl,/^team-artwork:/);
});
