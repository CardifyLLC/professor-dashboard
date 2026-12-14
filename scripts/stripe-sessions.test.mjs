import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshSnapshot, summarize } from '../supabase/functions/dashboard-stripe-sessions/snapshot.mjs';
const now = Date.parse('2026-12-14T10:00:00Z'), time = now / 1000;
const make = (id, extra={}) => ({ id, created: time - 100, status: 'complete', payment_status: 'paid', livemode:true,
  payment_intent:'pi_'+id, currency:'usd', amount_total: 1200, customer_details:{email:'A@example.com',name:'Artist'}, ...extra });
const pack = { productType:'print_package', packageId:'small', immediatePrints:'40', lockedPrints:'5' };
const refund = (id, amount) => ({ charge:{id: 'ch_'+id, payment_intent:'pi_'+id, amount_refunded:amount} });
const sync = (get, previous) => refreshSnapshot({previous, get, customerKey:async e=>e==='a@example.com'?'hash':'other', live:true,now});
const page = (data,has_more=false) => ({data,has_more});
test('paid sessions, repeated pages, multiple partial refunds, package data and UTC cutoffs', async()=>{
 const rows=[make('one',{metadata:pack}),make('two',{created:time-20*86400}),make('three',{metadata:pack,currency:'eur'}),make('four',{payment_status:'unpaid'})];
 const p = await sync(async (path,params)=>{
   if (path==='refunds') return page([refund('one',500),refund('one',500),refund('three',1200)]);
   assert.equal(params.status,'complete');assert.ok(!params['expand[]']);
   if (!params.starting_after) return page(rows.slice(0,2),true);
   assert.equal(params.starting_after,'two');return page(rows.slice(1));
 });
 const report=summarize(p,'all');
 assert.deepEqual(report.summary,{total_orders:3,refunded_orders:2,unique_customers:1});
 assert.equal(report.currency,null);assert.ok(report.daily.every(row=>row.net===null));
 assert.equal(report.print_packages.count,2);
 assert.deepEqual(report.print_packages.currencies.map(c=>[c.currency,c.net_cents]),[['EUR',0],['USD',700]]);
 assert.deepEqual(report.print_packages.purchases.map(row=>row.status),['Partially refunded','Refunded']);
 assert.equal(summarize(p,'7').summary.total_orders,2);
 assert.ok(!JSON.stringify(p.sessions.find(row=>row.id==='two')).includes('example.com'));
});
test('overlap catches late payment and updates an older refund without scanning paid history',async()=>{
 const old=make('historic',{created:time-80*86400,metadata:pack}),late=make('late',{created:time-5*86400});
 const first=await sync(async path=>path==='refunds'?page([]):page([old,{...late,payment_status:'unpaid'}]));
 const next=await sync(async (path,params)=>{
   if(path==='refunds')return page([refund('historic',1200)]);
   assert.equal(Number(params['created[gte]']),late.created);return page([late]);
 },first);
 assert.equal(next.pendingSince,null);assert.equal(next.sessions.length,2);
 assert.equal(summarize(next,'all').print_packages.purchases[0].status,'Refunded');
});
test('malformed or partial Stripe data never yields a completed refresh',async()=>{
 for(const fake of [()=>page([],true),()=>page([make('a')],true),()=>page([make('a',{livemode:false})]),path=>path==='refunds'?page([{charge:'ch_missing'}]):page([make('a')])]){
   await assert.rejects(sync(fake),/Incomplete Stripe data/);
 }
});
