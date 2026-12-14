import test from 'node:test';
import assert from 'node:assert/strict';

test('session reports are admin-only, cached reads skip Stripe, failed refresh keeps prior snapshot', async t=>{
  const originalDeno = globalThis.Deno;
  t.after(()=>{ globalThis.Deno = originalDeno; });
  const env = { SUPABASE_URL: 'https://fixture.invalid', SUPABASE_SERVICE_ROLE_KEY: 'worker', STRIPE_SECRET_KEY: 'sk_live_fixture' };
  let handler, admin = true, checks = 0, reads = 0, stripe = 0, writes = 0, revoke = false;
  globalThis.Deno = { env: {get: key=>env[key]}, serve: fn=>{handler=fn;} };
  t.mock.method(globalThis,'fetch',async input=>{
    const url = new URL(input);
    if(url.pathname==='/auth/v1/user') return Response.json({id:'admin-user'});
    if(url.pathname.endsWith('/dashboard_admins')) {
      checks++;
      return Response.json(admin && (!revoke || checks===1) ? [{user_id:'admin-user'}] : []);
    }
    if(url.pathname.endsWith('/dashboard_stripe_snapshot')){
      reads++;
      if(url.searchParams.has('revision'))writes++;
      return Response.json([{revision:'1',payload:{through:1700000000,sessions:[]}}]);
    }
    if(url.hostname==='api.stripe.com'){stripe++;return new Response(null,{status:503});}
    throw new Error('Unexpected request');
  });
  await import('../supabase/functions/dashboard-stripe-sessions/index.ts');
  const request=(token,method='GET',params='cached=1')=>handler(new Request('https://fixture.invalid/?days=all&'+params,{method,headers:token?{Authorization:'Bearer '+token}:{}}));
  assert.equal((await request()).status,401);
  assert.equal((await request('worker')).status,401);
  assert.equal((await request('admin','POST')).status,401);
  admin=false; assert.equal((await request('viewer')).status,403);assert.equal(reads,0);
  admin=true;checks=0;revoke=true; assert.equal((await request('admin')).status,403);
  revoke=false;const ok=await request('admin');assert.equal(ok.status,200);
  assert.equal(ok.headers.get('Cache-Control'),'private, no-store');
  assert.equal((await ok.json()).refresh_needed,true);assert.equal(stripe,0);
  assert.equal((await request('admin','GET','refresh=1')).status,503);
  assert.equal(stripe,1);assert.equal(writes,0);
});
