import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { APPROVED_RECALIBRATION, eligibleOrder, alreadyRegenerated, regenerateOne, runApprovedRegeneration } from './regenerate-regular-pdfs.mjs';

const orderId = '11111111-1111-4111-8111-111111111111';
function fixture(overrides = {}) {
  const state = {
    order: { id:orderId,status:'paid',payment_status:'paid',quantity:3,created_at:'2026-12-05T08:00:00Z',metadata:{},card_data:[{finish:'standard'}] },
    job: {order_id:orderId,status:'completed',storage_path:`${orderId}/old.pdf`,storage_paths:[`${orderId}/old.pdf`],completed_at:'2026-12-06T00:00:00Z',downloaded_at:'2026-12-07T00:00:00Z'},
    uploads:[],updates:[],renders:0,prepared:0,backups:new Map(),...overrides,
  };
  const db = {
    from(table) {
      let mutation, filters = [], fields, range = [0,199];
      const evaluate = () => {
        if (table==='orders') {
          assert.equal(mutation, undefined, 'Regeneration must never update orders');
          return {data:fields==='id,created_at' ? (state.candidates || [state.order]).slice(range[0],range[1]+1) : state.order};
        }
        assert.equal(table,'order_pdf_generations');
        if (mutation) {
          state.updates.push(mutation);
          if (!filters.every(([key,value])=>state.job[key]===value)) return {data:[]};
          Object.assign(state.job,mutation);
          return {data:[{order_id:orderId}]};
        }
        return {data:state.job ? structuredClone(state.job) : null};
      };
      const q = {select(value){fields=value;return q;},eq(key,value){filters.push([key,value]);return q;},gte(){return q;},lt(){return q;},lte(){return q;},order(){return q;},range(a,b){range=[a,b];return q;},update(value){mutation=value;return q;},single:async()=>evaluate(),maybeSingle:async()=>evaluate(),then(resolve,reject){return Promise.resolve(evaluate()).then(resolve,reject);}};
      return q;
    },
    storage:{from(bucket){assert.equal(bucket,'order-pdfs');return {download:async(path)=>{state.downloads=(state.downloads||0)+1;return state.failDownload?{error:{message:'failed'}}:{data:new Blob(['%PDF-retained'])};},upload:async(path,bytes,options)=>{
      assert.equal(options.upsert,false,'Never overwrite existing storage');
      assert.notEqual(path,`${orderId}/old.pdf`);
      if(path.endsWith('previous-generation.json')) {
        if(state.backups.has(path)) return {error:{statusCode:'409'}};
        state.backups.set(path,JSON.parse(Buffer.from(bytes).toString()));
      }
      state.uploads.push({path,bytes,options});
      state.onUpload?.(path,state);
      if(state.failUpload && path.endsWith('.pdf')) return {error:{statusCode:'500'}};
      return {data:{path}};
    }}}},
  };
  const deps = {db,maxCardsPerFile:2,orderId,log:()=>{},prepareOrder:async order=>{state.prepared++;return order;},cardsFromOrder:()=>Array.from({length:state.order.quantity},(_,i)=>({id:i})),generatePdf:async()=>{
    state.renders++;
    state.onRender?.(state);
    if(state.failRender===state.renders) throw new Error('Private artwork URL must not leak');
    return Buffer.from('%PDF-1.7\nsynthetic test bytes');
  }};
  return {state,deps};
}

test('only approved Pacific dates, paid/shipped regular orders and original snapshot qualify',()=>{
  const {state}=fixture();
  for (const created_at of [APPROVED_RECALIBRATION.from, APPROVED_RECALIBRATION.snapshot]) assert.equal(eligibleOrder({...state.order,created_at}),true);
  for (const created_at of [new Date(Date.parse(APPROVED_RECALIBRATION.from)-1).toISOString(),new Date(Date.parse(APPROVED_RECALIBRATION.snapshot)+1).toISOString(),APPROVED_RECALIBRATION.until]) assert.equal(eligibleOrder({...state.order,created_at}),false);
  assert.equal(eligibleOrder({...state.order,status:'shipped'}),true);
  for (const status of ['pending','cancelled','refunded']) assert.equal(eligibleOrder({...state.order,status}),false);
  assert.equal(eligibleOrder({...state.order,payment_status:'refunded'}),false);
  assert.equal(eligibleOrder({...state.order,metadata:{productType:'cardstock'}}),false);
  for (const finish of ['silver','rainbow','future-finish']) assert.equal(eligibleOrder({...state.order,card_data:[{finish}]}),false);
});

test('publish only after all parts succeed; retain old files and download audit',async()=>{
  const {state,deps}=fixture();
  const previous=structuredClone(state.job);
  state.onUpload=()=>assert.deepEqual(state.job,previous);
  const result=await regenerateOne(deps);
  assert.equal(result.status,'completed');assert.equal(result.parts,2);
  assert.equal(state.updates.length,1);
  assert.equal(state.job.storage_paths.length,2);
  assert.equal(state.job.downloaded_at,null);
  assert.equal(state.job.status,'completed');
  assert.ok(alreadyRegenerated(state.job));
  const backup=[...state.backups.values()][0];
  assert.deepEqual(backup.previous,previous);
  assert.ok(state.uploads.every(x=>x.path!==previous.storage_path));
});

test('completed regeneration is idempotent and does not upload or render again',async()=>{
  const {state,deps}=fixture();await regenerateOne(deps);
  const before={renders:state.renders,uploads:state.uploads.length,updates:state.updates.length,prepared:state.prepared};
  assert.equal((await regenerateOne(deps)).status,'already_completed');
  assert.deepEqual({renders:state.renders,uploads:state.uploads.length,updates:state.updates.length,prepared:state.prepared},before);
});

test('v1, v2 and v3 completions are replaced by v4; retained parts validate before atomic publication',async()=>{
 for(const previousVersion of ['v1','v2','v3']){
 const {state,deps}=fixture();
 state.order.card_data=[];
 state.job.total_cards=3;state.job.total_parts=2;
 state.job.storage_path=`${orderId}/regular-calibration-20261209-${previousVersion}/a.pdf`;
 state.job.storage_paths=[state.job.storage_path,`${orderId}/regular-calibration-20261209-${previousVersion}/b.pdf`];
 assert.equal(alreadyRegenerated(state.job),false);
 const counts=[];
 deps.recalibratePdf=async(bytes,count)=>{counts.push(count);assert.equal(state.updates.length,0);return {bytes:Buffer.from('%PDF-verified'),report:{cards:count}};};
 assert.equal((await regenerateOne(deps)).status,'completed');
 assert.deepEqual(counts,[2,1]);assert.equal(state.prepared,0);assert.equal(state.renders,0);
 assert.equal(state.updates.length,1);assert.match(state.job.storage_path,/regular-calibration-20261210-v4/);
 }
});

test('retained source download or geometry failure preserves the currently published files',async()=>{
 for(const failDownload of [false,true]){
  const {state,deps}=fixture({failDownload});state.job.total_cards=3;
  state.job.storage_paths=[state.job.storage_path,`${orderId}/old-part2.pdf`];
  const previous=structuredClone(state.job);
  deps.recalibratePdf=async()=>{throw new Error('Unknown geometry');};
  assert.equal((await regenerateOne(deps)).status,'failed');
  assert.equal(state.updates.length,0);assert.deepEqual(state.job,previous);
 }
});

test('a second-part rendering failure preserves the old published PDF and hides private error text',async()=>{
  const {state,deps}=fixture({failRender:2});const previous=structuredClone(state.job);
  const result=await regenerateOne(deps);
  assert.equal(result.status,'failed');assert.equal(result.stage,'render_part_2');
  assert.deepEqual(state.job,previous);assert.equal(state.updates.length,0);
  assert.ok(!JSON.stringify(result).includes('Private artwork'));
});

test('failed upload leaves the previous PDF and all counts unchanged',async()=>{
  const {state,deps}=fixture({failUpload:true});const previous=structuredClone(state.job);
  assert.equal((await regenerateOne(deps)).stage,'upload_part_1');
  assert.deepEqual(state.job,previous);assert.equal(state.updates.length,0);
});

test('retry after partial failure preserves the original backup and uses new paths',async()=>{
  const {state,deps}=fixture({failRender:2});await regenerateOne(deps);
  const uploaded=state.uploads.filter(x=>x.path.endsWith('.pdf')).map(x=>x.path);
  state.failRender=null;
  assert.equal((await regenerateOne(deps)).status,'completed');
  assert.equal(state.backups.size,1);
  assert.ok(state.job.storage_paths.every(path=>!uploaded.includes(path)));
});

test('cancelled/refunded order during rendering cannot publish',async()=>{
  const {state,deps}=fixture();const previous=structuredClone(state.job);
  state.onRender=s=>{s.order.payment_status='refunded';};
  assert.equal((await regenerateOne(deps)).stage,'recheck_order');
  assert.deepEqual(state.job,previous);assert.equal(state.updates.length,0);
});

test('concurrent PDF publication wins; this run cannot overwrite it',async()=>{
  const {state,deps}=fixture();
  state.onRender=s=>{s.job.storage_path='concurrent-generation.pdf';};
  assert.equal((await regenerateOne(deps)).stage,'publish_completed_pdf');
  assert.equal(state.job.storage_path,'concurrent-generation.pdf');
});

test('normal queue, nonregular orders, quantity mismatch and missing originals fail without replacing PDFs',async()=>{
  for (const status of ['processing','failed']) {
    const {state,deps}=fixture();state.job.status=status;
    assert.equal((await regenerateOne(deps)).status,'skipped');assert.equal(state.renders,0);
  }
  let f=fixture();f.state.order.card_data=[{finish:'silver'}];
  assert.equal((await regenerateOne(f.deps)).status,'skipped');assert.equal(f.state.prepared,0);
  f=fixture();f.deps.cardsFromOrder=()=>[{id:0}];
  assert.equal((await regenerateOne(f.deps)).status,'failed');assert.equal(f.state.updates.length,0);
  f=fixture();f.deps.prepareOrder=async()=>{throw new Error('missing artwork');};
  assert.equal((await regenerateOne(f.deps)).stage,'prepare_artwork');assert.equal(f.state.updates.length,0);
});

test('shards partition a stable, paginated candidate set without duplicate work',async t=>{
  t.mock.method(console,'log',()=>{});
  const candidates=Array.from({length:205},(_,i)=>({id:String(i).padStart(4,'0'),created_at:'2026-12-05T08:00:00Z'}));
  const counts=[];
  for(let shard=0;shard<12;shard++) {
    const {state,deps}=fixture({candidates,job:null});
    const result=await runApprovedRegeneration(deps,{PDF_RECALIBRATION_SHARDS:'12',PDF_RECALIBRATION_SHARD:String(shard)});
    counts.push(result.candidates);assert.equal(state.uploads.length,0);
  }
  assert.deepEqual(counts,[18,17,17,17,17,17,17,17,17,17,17,17]);
});

test('recalibration workflow has no customer notification credentials and uses the fixed mode',async()=>{
  const workflow=await readFile(new URL('../.github/workflows/regenerate-regular-order-pdfs.yml',import.meta.url),'utf8');
  assert.ok(workflow.includes('--regenerate-regular-20261210'));
  assert.doesNotMatch(workflow,/RESEND|GMAIL|ORDER_PDF_WEBHOOK_SECRET|OPERATIONS_ALERT_WEBHOOK/);
});
