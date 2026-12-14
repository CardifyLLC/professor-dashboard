import { refreshSnapshot, summarize } from './snapshot.mjs';

const headers = {
  'Content-Type': 'application/json', 'Cache-Control': 'private, no-store',
  'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
};
const send = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers });
const origin = Deno.env.get('SUPABASE_URL')!;
const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const secret = Deno.env.get('STRIPE_SECRET_KEY')!;
const serviceHeaders = { apikey: service, Authorization: 'Bearer ' + service };
const live = /^(sk|rk)_live_/.test(secret);
const mode = live ? 'live' : 'test';
const table = origin + '/rest/v1/dashboard_stripe_snapshot';
const encoder = new TextEncoder();
const hmac = crypto.subtle.importKey('raw', encoder.encode(service), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
async function customerKey(email: string) {
  const bytes = await crypto.subtle.sign('HMAC', await hmac, encoder.encode('dashboard:customer:' + email));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
async function admin(id: string) {
  const response = await fetch(origin + '/rest/v1/dashboard_admins?select=user_id&enabled=eq.true&limit=1&user_id=eq.' + encodeURIComponent(id),
    { headers: serviceHeaders, signal: AbortSignal.timeout(6000) });
  return response.ok && (await response.json())[0]?.user_id === id;
}
async function current() {
  const response = await fetch(table + '?select=revision,payload&id=eq.' + mode,
    { headers: serviceHeaders, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Snapshot read failed');
  return (await response.json())[0];
}
async function refresh(previous: {revision: string; payload: object} | undefined) {
  if (!/^(sk|rk)_(live|test)_/.test(secret)) throw new Error('Stripe configuration missing');
  const deadline = AbortSignal.timeout(previous ? 24000 : 110000);
  const get = async (path: string, params: Record<string, string>) => {
    const response = await fetch('https://api.stripe.com/v1/' + path + '?' + new URLSearchParams(params), {
      redirect: 'error', headers: { Authorization: 'Bearer ' + secret },
      signal: AbortSignal.any([deadline, AbortSignal.timeout(15000)]),
    });
    if (!response.ok) {
      console.warn('Stripe read failed', path, response.status);
      throw new Error('Provider unavailable');
    }
    return response.json();
  };
  const now = Date.now();
  const payload = await refreshSnapshot({ previous: previous?.payload, get, customerKey, now, live });
  // Compare revisions to prevent a late refresh overwriting a newer snapshot.
  const path = previous ? '?id=eq.' + mode + '&revision=eq.' + previous.revision + '&select=revision' : '?select=revision';
  const response = await fetch(table + path, {
    method: previous ? 'PATCH' : 'POST',
    headers: { ...serviceHeaders, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ id: mode, revision: crypto.randomUUID(), checked_at: new Date(now).toISOString(), payload }),
    signal: AbortSignal.timeout(9000),
  });
  if (response.ok && (await response.json()).length === 1) return payload;
  if (response.ok || response.status === 409) {
    const winner = await current();
    if (winner?.payload?.through >= payload.through) return winner.payload;
  }
  throw new Error('Snapshot update failed');
}
let inFlight: Promise<Awaited<ReturnType<typeof refresh>>> | undefined;
Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (!['GET', 'POST'].includes(request.method)) return send(405, { error: 'Method not allowed.' });
  const params = new URL(request.url).searchParams;
  const days = params.get('days') || '30';
  if (!['7','14','30','all'].includes(days)) return send(400, { error: 'Invalid reporting period.' });
  const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  const warm = request.method === 'POST';
  if (!token || !service || (warm ? token !== service : token === service)) return send(401, { error: 'Authentication required.' });
  try {
    let id;
    if (!warm) {
      const auth = await fetch(origin + '/auth/v1/user', { headers: { apikey: service, Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6000) });
      if (!auth.ok || !(id = (await auth.json()).id)) return send(401, { error: 'Sign in again.' });
      if (!await admin(id)) return send(403, { error: 'Administrator access required.' });
    }
    const previous = await current();
    let payload = previous?.payload;
    const cached = !warm && params.get('cached') === '1' && payload && Date.now() - payload.through * 1000 > 60000;
    if (!cached && (!payload || warm || params.get('refresh') === '1' || Date.now() - payload.through * 1000 > 60000)) {
      inFlight ??= refresh(previous).finally(() => { inFlight = undefined; });
      payload = await inFlight;
    }
    const report = summarize(payload, days);
    if (warm) return send(200, { mode, checked_at: report.checked_at, summary: report.summary, packages: report.print_packages.count });
    if (!await admin(id)) return send(403, { error: 'Administrator access required.' });
    return send(200, { ...report, refresh_needed: Boolean(cached) });
  } catch (error) {
    console.error('Stripe snapshot unavailable', error instanceof Error ? error.name : 'unknown');
    return send(503, { error: 'Stripe data is temporarily unavailable. Please refresh.' });
  }
});
