import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import handler from '../api/order-contact.js';
import { createOrderContactHandler } from '../server/dashboard-access.mjs';
import { orderContactFields, requestOrderContactSave } from '../src/services/orderContact.mjs';

const adminId = '00000000-0000-4000-a000-000000000001';
const row = {
    id: '00000000-0000-4000-a000-000000000002', updated_at: '2026-12-10T23:15:53.56987+00:00',
    customer_name: 'Example', customer_email: 'example@example.test', shipping_country: 'US',
    shipping_address: { line1: '1 Sample St', city: 'Portland', country: 'US', extra: 'keep' },
};
const body = { id: row.id, updated_at: row.updated_at, changes: { customer_name: 'Corrected' } };
const auth = async () => ({ Authorization: 'Bearer admin-session' });

function fixture({ admin = true, race = false, denied = false } = {}) {
    const calls = [];
    const service = createOrderContactHandler({
        createClient,
        env: { VITE_SUPABASE_URL: 'https://fixture.invalid', VITE_SUPABASE_ANON_KEY: 'public-test' },
        fetchImpl: async (url, init) => {
            const { pathname, searchParams } = new URL(url);
            const headers = new Headers(init.headers);
            const patch = init.body && JSON.parse(init.body);
            calls.push({ pathname, searchParams, headers, method: init.method, patch });
            if (pathname === '/auth/v1/user') return Response.json({ id: adminId });
            if (pathname === '/rest/v1/dashboard_admins') return Response.json(admin ? [{ user_id: adminId }] : []);
            if (pathname !== '/rest/v1/orders') throw new Error('Unexpected table');
            if (init.method === 'GET') return Response.json([row]);
            if (race) return Response.json({ code: 'PGRST116', details: 'The result contains 0 rows' }, { status: 406 });
            if (denied) return Response.json({ code: '42501', message: 'private database error' }, { status: 403 });
            const next = { ...row, ...patch, updated_at: '2026-12-15T08:00:00+00:00' };
            return Response.json(headers.get('accept') === 'application/vnd.pgrst.object+json' ? next : [next]);
        },
    });
    async function post(url, options) {
        assert.equal(url, '/api/order-contact');
        assert.equal(options.method, 'POST');
        const headers = {};
        let content;
        const response = { setHeader(k, v) { headers[k] = v; }, end(v) { content = v; } };
        await service({ method: options.method, headers: { authorization: options.headers.Authorization }, body: options.body }, response);
        assert.match(headers['Cache-Control'], /no-store/);
        return new Response(content, { status: response.statusCode });
    }
    return { calls, post, send: async data => post('/api/order-contact', { method: 'POST', headers: await auth(), body: data }) };
}

test('deployed entry point refuses unauthenticated saves and non-POST requests', async () => {
    for (const [method, status] of [['POST', 401], ['GET', 405]]) {
        const response = { setHeader() {}, end() {} };
        await handler({ method, headers: {}, body }, response);
        assert.equal(response.statusCode, status);
    }
});

test('name-only edit goes through the dashboard and SDK with the original admin identity', async () => {
    const { calls, post } = fixture();
    const draft = { ...orderContactFields(row), ...body.changes };
    const saved = await requestOrderContactSave(row, draft, auth, (url, opts) => {
        assert.deepEqual(JSON.parse(opts.body), body);
        return post(url, opts);
    });
    assert.equal(saved.customer_name, 'Corrected');
    assert.deepEqual(calls.map(c => c.pathname), ['/auth/v1/user', '/rest/v1/dashboard_admins', '/rest/v1/orders', '/rest/v1/orders']);
    for (const call of calls) {
        assert.equal(call.headers.get('authorization'), 'Bearer admin-session');
        assert.equal(call.headers.get('apikey'), 'public-test');
    }
    assert.equal(calls[1].searchParams.get('user_id'), 'eq.' + adminId);
    assert.equal(calls[1].searchParams.get('enabled'), 'eq.true');
    const last = calls.at(-1);
    assert.equal(last.method, 'PATCH');
    assert.equal(last.searchParams.get('updated_at'), 'eq.' + row.updated_at);
    assert.equal(last.searchParams.get('id'), 'eq.' + row.id);
    assert.deepEqual(last.patch, body.changes);
});

test('address corrections preserve existing metadata from the database', async () => {
    const { post } = fixture();
    const saved = await requestOrderContactSave(row, { line1: '2 Sample St', country: 'ca' }, auth, post);
    assert.deepEqual(saved.shipping_address, { ...row.shipping_address, line1: '2 Sample St', country: 'CA' });
    assert.equal(saved.shipping_country, 'CA');
});

test('viewers, stale forms, invalid email and unrelated fields cannot update an order', async () => {
    for (const [admin, data, status] of [
        [false, body, 403], [true, { ...body, updated_at: 'older' }, 409],
        [true, { ...body, changes: { customer_email: 'invalid' } }, 400],
        [true, { ...body, changes: { status: 'paid' } }, 400],
        [true, { ...body, changes: { shipping_address: {} } }, 400],
    ]) {
        const { calls, send } = fixture({ admin });
        assert.equal((await send(data)).status, status);
        assert.equal(calls.some(c => c.method === 'PATCH'), false);
        if (!admin) assert.equal(calls.some(c => c.pathname === '/rest/v1/orders'), false);
    }
});

test('race during save and denied access have safe actionable errors and no retry', async () => {
    for (const options of [{ race: true }, { denied: true }]) {
        const { calls, post } = fixture(options);
        await assert.rejects(requestOrderContactSave(row, body.changes, auth, post),
            options.race ? /order changed/ : /Access denied/);
        assert.equal(calls.filter(c => c.method === 'PATCH').length, 1);
    }
});

test('no-op does not contact the dashboard, and network uncertainty never retries', async () => {
    let attempts = 0;
    const offline = () => { attempts++; throw new Error('offline'); };
    assert.equal(await requestOrderContactSave(row, orderContactFields(row), offline, offline), null);
    await assert.rejects(requestOrderContactSave(row, body.changes, auth, offline), /Reopen the order/);
    assert.equal(attempts, 1);
});
