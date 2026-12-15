const addressKeys = ['line1', 'line2', 'city', 'state', 'postal_code', 'country'];
const columns = 'id,customer_name,customer_email,shipping_address,shipping_country,updated_at';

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

export async function saveOrderContact(client, order, draft) {
    if (!order.id || order.updated_at === undefined) throw new Error('Reopen this order to load the latest details.');
    const patch = orderContactPatch(order, draft);
    if (!Object.keys(patch).length) return null;

    // Use the signed-in admin's session and the existing orders RLS policy.
    // Match the exact revision displayed when the form opened, including legacy NULLs.
    let saved;
    try {
        const query = client.from('orders').update(patch).eq('id', order.id);
        const guarded = order.updated_at === null
            ? query.is('updated_at', null)
            : query.eq('updated_at', order.updated_at);
        const { data, error } = await guarded.select(columns).maybeSingle();
        if (error) throw error;
        saved = data;
    } catch {
        throw new Error('Could not confirm the save. Reopen the order to check its details before retrying.');
    }
    if (!saved || saved.id !== order.id) {
        throw new Error('The order changed or is no longer accessible. Reopen the order before editing again.');
    }
    return saved;
}
