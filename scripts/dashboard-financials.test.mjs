import test from 'node:test';
import assert from 'node:assert/strict';
import { collectBusinessReport } from '../server/report-sources.mjs';
import { createBusinessReportHandler } from '../server/business-report.mjs';

const start = '2026-12-01T00:00:00Z', end = '2026-12-08T00:00:00Z';
const env = { STRIPE_SECRET_KEY: 'sk_live_fixture', SUPABASE_URL: 'https://test.invalid', SUPABASE_SERVICE_ROLE_KEY:'worker' };
const session = { id:'cs_fixture', intent:'pi_1', amount:1000, currency:'USD', package:{immediate_prints:40} };
function fixture(index, calls) {
  const tables = { reporting_order_facts: [], reporting_ledger_facts: [
    {id:'l1', entry_type:'purchase', prints_delta:40, external_reference:'cs_fixture', created_at:start}
  ], reporting_reconciliation_evidence:[], feedback_claims:[] };
  return {from(table) {
    calls.push(table);
    return {
      select() { return this; }, order() { return this; },
      eq(field,value) { assert.deepEqual([field,value],['id','live']);return this; },
      maybeSingle() { return {data:{payload:{sessions:index}}}; },
      range() { return {data:tables[table]}; },limit() { return {data:tables[table]}; }
    };
  }};
}
const source = {status:'succeeded',paid:true,captured:true,id:'ch_1',amount:1000,currency:'usd',payment_intent:'pi_1'};
const movement = {id:'txn',type:'charge',amount:1000,created:Date.parse(start)/1000,currency:'usd',source};
test('interactive cash matches package units without per-payment calls or unrelated tables',async()=>{
  const calls=[], requests=[];
  const r = await collectBusinessReport({db:fixture([session],calls),env,start,end,financialsOnly:true,fetchImpl:async url=>{
    requests.push(new URL(url)); return Response.json({data:[movement],has_more:false});
  }});
  assert.deepEqual(requests.map(r=>r.pathname),['/v1/balance_transactions']);
  assert.equal(requests[0].searchParams.get('created[gte]'),String(Date.parse(start)/1000));
  assert.equal(calls.length,5);assert.ok(!calls.includes('journey_events'));
  assert.equal(r.financials.reconciliation.stripe_and_prints.status,'matched');
  assert.equal(r.financials.currencies[0].net_cash_minor,1000);
  assert.equal(r.financials.prints.purchased,40);
  assert.equal(r.financials.status,'partial'); // No PayPal config in this fixture.
  assert.deepEqual(Object.keys(r),['financials']);
});
test('new payments absent from the index still resolve against Stripe',async()=>{
  const requests=[];
  const r=await collectBusinessReport({db:fixture([],[]),env,start,end,financialsOnly:true,fetchImpl:async url=>{
    const u=new URL(url);requests.push(u.pathname);
    if(u.pathname==='/v1/checkout/sessions') {
      assert.equal(u.searchParams.get('payment_intent'),'pi_1');
      return Response.json({data:[{id:session.id,amount_total:1000,currency:'usd',metadata:{productType:'print_package',immediatePrints:'40'}}]});
    }
    return Response.json({data:[movement],has_more:false});
  }});
  assert.equal(requests.length,2);
  assert.equal(r.financials.reconciliation.stripe_and_prints.status,'matched');
});
test('financial view rejects non-admin requests and never changes regular reports', async()=>{
  let allowed=false, collected=[],status;
  const db={auth:{getUser:async()=>({data:{user:{id:'u'}}})},from(){return {select(){return this;},eq(){return this;},maybeSingle(){return {data:allowed?{user_id:'u'}:null};}};}};
  const handler=createBusinessReportHandler({env,createClient:()=>db,collect: async input=>{collected.push(input.financialsOnly);return {financials:{}};}});
  const request=async query=>handler({url:'/api/business-report?'+query,method:'GET',headers:{authorization:'Bearer admin'}},{set statusCode(s){status=s;},setHeader(){},end(){}});
  await request('view=financials&kind=range&days=7');assert.equal(status,403);assert.equal(collected.length,0);
  allowed=true;
  for(const q of ['view=financials&kind=range&days=7','kind=range&days=7','kind=daily','kind=weekly'])await request(q);
  assert.deepEqual(collected,[true,false,false,false]);
});
