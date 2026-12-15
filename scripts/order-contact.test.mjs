import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { orderContactFields, orderContactPatch, saveOrderContact } from '../src/services/orderContact.mjs';

const order = {
    id: 'sample', updated_at: '2026-12-15T00:00:00.123456+00:00', status: 'paid', user_id: 'owner',
    customer_name: 'Sample Buyer', customer_email: 'sample@example.test', shipping_country: 'US',
    shipping_address: {
        line1: '123 Example St', line2: 'Unit 1', city: 'Portland', state: 'OR',
        postal_code: '97201', country: 'US', extra: { reference: 'keep' },
    },
};

test('only order contact fields can be changed, even if additional keys are supplied', () => {
    assert.deepEqual(orderContactPatch(order, {
        customer_name: '  María Example  ', customer_email: 'sample+new@example.test ',
        customer_phone: 'other', status: 'shipped', user_id: 'other', id: 'other',
        total_amount_cents: 0, payment_status: 'refunded', shipping_address: {}, shipping_country: 'GB',
    }), { customer_name: 'María Example', customer_email: 'sample+new@example.test' });
});

test('preserves unknown fields and clears optional fields even for double-encoded JSON', () => {
    const legacy = { ...order, shipping_address: JSON.stringify(JSON.stringify(order.shipping_address)) };
    assert.equal(orderContactFields(legacy).city, 'Portland');
    assert.deepEqual(orderContactPatch(legacy, { line2: '', postal_code: ' 01234 ' }), {
        shipping_address: { ...order.shipping_address, line2: '', postal_code: '01234' },
    });
});

test('country code is kept in sync and international postal codes stay as strings', () => {
    const patch = orderContactPatch(order, { city: 'Montréal', country: 'ca', state: 'QC', postal_code: 'H2X 1Y4' });
    assert.equal(patch.shipping_country, 'CA');
    assert.deepEqual(patch.shipping_address, {
        ...order.shipping_address, country: 'CA', city: 'Montréal', state: 'QC', postal_code: 'H2X 1Y4',
    });
});

test('a matching legacy alias follows a correction while a distinct recipient is preserved', () => {
    const address = { ...order.shipping_address, name: 'Gift recipient', email: order.customer_email };
    const patch = orderContactPatch({ ...order, shipping_address: address }, {
        customer_name: 'Another Buyer', customer_email: 'buyer@example.test',
    });
    assert.deepEqual(patch.shipping_address, { ...address, email: 'buyer@example.test' });
});

test('invalid input and unreadable addresses cannot cause a destructive overwrite', () => {
    for (const fields of [
        { customer_name: '  ' }, { customer_email: 'invalid' }, { customer_email: 'a@b.test\nBcc:x@y.test' },
        { line1: '  ' }, { city: '' }, { country: 'UK1' }, { postal_code: 12345 }, { state: 'x'.repeat(260) },
    ]) assert.throws(() => orderContactPatch(order, fields));
    for (const shipping_address of ['bad-json', 'null', ['invalid']]) {
        const legacy = { ...order, shipping_address };
        assert.throws(() => orderContactPatch(legacy, { city: 'New city' }), /could not be read/);
        assert.deepEqual(orderContactPatch(legacy, { customer_name: 'Corrected' }), { customer_name: 'Corrected' });
    }
});

test('unchanged details and missing revision do not make a request', async () => {
    assert.equal(await saveOrderContact(null, order, { ...orderContactFields(order), line2: ' Unit 1 ' }), null);
    await assert.rejects(saveOrderContact(null, { ...order, updated_at: undefined }, { city: 'London' }), /Reopen/);
});

function fixture(result) {
    const calls = [];
    const client = { calls, maybeSingle: async () => result };
    for (const method of ['from', 'update', 'eq', 'is', 'select']) {
        client[method] = (...args) => { calls.push([method, ...args]); return client; };
    }
    return client;
}

test('a single guarded update returns the saved revision and never reloads artwork', async () => {
    for (const updated_at of [order.updated_at, null]) {
        const patch = { customer_name: 'Corrected' };
        const data = { id: order.id, updated_at: 'next', ...patch };
        const client = fixture({ data });
        assert.deepEqual(await saveOrderContact(client, { ...order, updated_at }, patch), data);
        assert.deepEqual(client.calls, [
            ['from', 'orders'], ['update', patch], ['eq', 'id', order.id],
            [updated_at === null ? 'is' : 'eq', 'updated_at', updated_at],
            ['select', 'id,customer_name,customer_email,shipping_address,shipping_country,updated_at'],
        ]);
    }
});

test('stale, denied and unconfirmed saves never report success or retry', async () => {
    for (const result of [{ data: null }, { error: { code: '42501', message: 'internal details' } }, { data: { id: 'different' } }]) {
        const client = fixture(result);
        await assert.rejects(saveOrderContact(client, order, { line2: 'Apt 5' }), /Reopen/);
        assert.equal(client.calls.filter(([method]) => method === 'update').length, 1);
    }
});

test('the Supabase SDK issues one PATCH scoped to the order and exact timestamp', async () => {
    const requests = [];
    const client = createClient('https://fixture.invalid', 'test-only', {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { fetch: async (url, options) => {
            requests.push({ url: new URL(url), options });
            const row = { id: order.id, updated_at: 'next', customer_name: 'Corrected' };
            const single = new Headers(options.headers).get('Accept') === 'application/vnd.pgrst.object+json';
            return Response.json(single ? row : [row]);
        } },
    });
    const result = await saveOrderContact(client, order, { customer_name: 'Corrected' });
    assert.equal(result.updated_at, 'next');
    assert.equal(requests.length, 1);
    const [{ url, options }] = requests;
    assert.equal(options.method, 'PATCH');
    assert.equal(url.pathname, '/rest/v1/orders');
    assert.equal(url.searchParams.get('id'), 'eq.' + order.id);
    assert.equal(url.searchParams.get('updated_at'), 'eq.' + order.updated_at);
    assert.deepEqual(JSON.parse(options.body), { customer_name: 'Corrected' });
});
