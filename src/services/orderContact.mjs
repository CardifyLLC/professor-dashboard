const addressKeys = ['line1', 'line2', 'city', 'state', 'postal_code', 'country'];
export const orderContactColumns = 'id,customer_name,customer_email,shipping_address,shipping_country,updated_at';
const unconfirmed = 'Could not confirm the save. Reopen the order to check its details before retrying.';
const conflict = 'The order changed or is no longer accessible. Reopen the order before editing again.';

export class OrderContactError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function readAddress(value) {
    if (value == null || value === '') return {};
    // Older imports sometimes contain a JSON string inside the JSON column.
    try {
        for (let i = 0; i < 2 && typeof value === 'string'; i++) value = JSON.parse(value);
    } catch {
        return null;
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export function orderContactFields(order) {
    const address = readAddress(order.shipping_address) || {};
    const fields = {
        customer_name: order.customer_name ?? '',
        customer_email: order.customer_email ?? '',
    };
    for (const key of addressKeys) fields[key] = String(address[key] ?? '');
    fields.country ||= order.shipping_country ?? '';
    return fields;
}

export function orderContactPatch(order, draft) {
    const before = orderContactFields(order);
    const changes = {};
    for (const key of Object.keys(before)) {
        if (!Object.hasOwn(draft, key) || before[key] === draft[key]) continue;
        if (typeof draft[key] !== 'string' || /[\r\n\u2028\u2029]/.test(draft[key])) {
            throw new Error('Enter each field on a single line.');
        }
        const value = draft[key].trim();
        if (value.length > 254) throw new Error('Use at most 254 characters per field.');
        if (before[key].trim() !== value) changes[key] = value;
    }
    const patch = {};
    if ('customer_name' in changes) {
        if (!changes.customer_name) throw new Error('Enter the customer’s name.');
        patch.customer_name = changes.customer_name;
    }
    if ('customer_email' in changes) {
        if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(changes.customer_email)) {
            throw new Error('Enter one valid email address.');
        }
        patch.customer_email = changes.customer_email;
    }

    const address = readAddress(order.shipping_address);
    const shippingChanges = {};
    for (const key of addressKeys) {
        if (key in changes) shippingChanges[key] = changes[key];
    }
    if (Object.keys(shippingChanges).length) {
        if (!address) throw new Error('The saved address could not be read. Contact support before replacing it.');
        const next = { ...before, ...shippingChanges };
        if (!next.line1.trim() || !next.city.trim()) throw new Error('Enter a street address and city.');
        if (!/^[a-z]{2}$/i.test(next.country)) throw new Error('Enter a two-letter country code, such as US or GB.');
        shippingChanges.country = next.country.toUpperCase();
        if ('country' in changes) patch.shipping_country = shippingChanges.country;
    }
    // Only synchronize legacy aliases that previously matched the order contact.
    for (const key of ['name', 'email']) {
        const column = 'customer_' + key;
        if (column in patch && address?.[key] && address[key] === before[column]) {
            shippingChanges[key] = patch[column];
        }
    }
    if (Object.keys(shippingChanges).length) patch.shipping_address = { ...address, ...shippingChanges };
    return patch;
}

// Use a same-origin POST. Direct browser PATCH requests to Supabase can stop at preflight.
export async function requestOrderContactSave(order, draft, getHeaders, fetchImpl = fetch) {
    if (!order.id || order.updated_at === undefined) throw new Error('Reopen this order to load the latest details.');
    const patch = orderContactPatch(order, draft);
    if (!Object.keys(patch).length) return null;
    const changes = {};
    for (const [key, value] of Object.entries(orderContactFields(order))) {
        if (Object.hasOwn(draft, key) && draft[key] !== value) changes[key] = draft[key];
    }
    const headers = await getHeaders();
    let response, result;
    try {
        response = await fetchImpl('/api/order-contact', {
            method: 'POST',
            headers: { Authorization: headers.Authorization, 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: order.id, updated_at: order.updated_at, changes }),
            cache: 'no-store',
            redirect: 'error',
        });
        result = await response.json();
    } catch {
        throw new Error(unconfirmed);
    }
    if (!response.ok) throw new Error(result?.error || unconfirmed);
    if (result?.order?.id !== order.id || result.order.updated_at === undefined) throw new Error(unconfirmed);
    return result.order;
}

export async function saveOrderContact(client, order, draft) {
    if (!order.id || order.updated_at === undefined) throw new OrderContactError(409, conflict);
    let patch;
    try {
        patch = orderContactPatch(order, draft);
    } catch (error) {
        throw new OrderContactError(400, error.message);
    }
    if (!Object.keys(patch).length) return null;

    // Use the signed-in admin's session and the existing orders RLS policy.
    // Match the exact revision displayed when the form opened, including legacy NULLs.
    let saved;
    try {
        const query = client.from('orders').update(patch).eq('id', order.id);
        const guarded = order.updated_at === null
            ? query.is('updated_at', null)
            : query.eq('updated_at', order.updated_at);
        const { data, error } = await guarded.select(orderContactColumns).maybeSingle();
        if (error) throw error;
        saved = data;
    } catch (error) {
        if (error?.code === '42501') throw new OrderContactError(403, 'Access denied. Reopen the dashboard with an enabled administrator account.');
        if (['23514', '23502', '22001'].includes(error?.code)) {
            throw new OrderContactError(400, 'The database rejected these details. Check the contact and shipping fields.');
        }
        throw new OrderContactError(502, unconfirmed);
    }
    if (!saved || saved.id !== order.id) {
        throw new OrderContactError(409, conflict);
    }
    return saved;
}
