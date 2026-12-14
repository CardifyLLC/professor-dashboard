// Stripe remains the source of paid status, package metadata and actual refunds.
// Store only the fields required by the two admin reports. Regular customer emails
// become keyed digests for distinct counts. Never store full provider responses.
const DAY = 86400;
const check = (ok) => { if (!ok) throw new Error('Incomplete Stripe data'); };
const minor = n => Number.isSafeInteger(n) && n >= 0;

async function* pages(get, path, filters) {
  const cursors = new Set();
  let cursor;
  for (let n = 0; n < 500; n++) {
    const page = await get(path, { limit: '100', ...filters, ...(cursor ? { starting_after: cursor } : {}) });
    check(Array.isArray(page.data) && typeof page.has_more === 'boolean');
    yield page.data;
    if (!page.has_more) return;
    cursor = page.data.at(-1)?.id;
    check(cursor && !cursors.has(cursor));
    cursors.add(cursor);
  }
  throw new Error('Stripe page limit reached');
}

async function refundsByIntent(get) {
  // Refunds can affect a purchase of any age. Read the current charge amount
  // once per charge, even when there have been multiple partial refunds.
  const charges = new Map(), amounts = new Map();
  for await (const rows of pages(get, 'refunds', { 'expand[]': 'data.charge' })) {
    for (const row of rows) {
      const charge = row.charge;
      if (charge == null && !row.payment_intent) continue;
      check(charge?.id && minor(charge.amount_refunded));
      if (charges.has(charge.id)) continue;
      charges.set(charge.id, true);
      const intent = charge.payment_intent || row.payment_intent;
      if (intent) amounts.set(intent, (amounts.get(intent) || 0) + charge.amount_refunded);
    }
  }
  return amounts;
}

export async function refreshSnapshot({ previous, get, customerKey, now, live }) {
  const sessions = new Map((previous?.sessions || []).map(s => [s.id, s]));
  // A session may complete after creation. Overlap the previous two days and
  // keep revisiting older completed sessions still waiting for asynchronous payment.
  const from = previous ? Math.min(previous.through - 2 * DAY, previous.pendingSince ?? Infinity) : null;
  const through = Math.floor(now / 1000);
  const params = { status: 'complete', 'created[lt]': String(through) };
  if (from != null) params['created[gte]'] = String(from);
  let pendingSince = null;
  for await (const rows of pages(get, 'checkout/sessions', params)) {
    for (const s of rows) {
      check(s.id && s.livemode === live && Number.isSafeInteger(s.created) && s.status === 'complete');
      if (s.payment_status !== 'paid') {
        check(['unpaid', 'no_payment_required'].includes(s.payment_status));
        if (s.payment_status === 'unpaid') pendingSince = Math.min(pendingSince ?? Infinity, s.created);
        continue;
      }
      check(minor(s.amount_total) && /^[a-z]{3}$/i.test(s.currency) && (!s.payment_intent || typeof s.payment_intent === 'string'));
      const email = (s.customer_details?.email || s.customer_email || '').trim();
      const m = s.metadata || {};
      const data = { id: s.id, created: s.created, amount: s.amount_total, currency: s.currency.toUpperCase(),
        intent: s.payment_intent || null, customer: email ? await customerKey(email.toLowerCase()) : null };
      for (const key of ['order_id', 'orderId', 'tempOrderId']) if (m[key]) data[key] = m[key];
      if (m.productType === 'print_package') {
        data.package = { package_id: m.packageId || 'PRINTS', customer_name: s.customer_details?.name || '',
          customer_email: email, immediate_prints: Number(m.immediatePrints || 0), locked_prints: Number(m.lockedPrints || 0) };
        check(minor(data.package.immediate_prints) && minor(data.package.locked_prints));
      }
      sessions.set(data.id, data);
    }
  }
  const refunds = await refundsByIntent(get);
  for (const s of sessions.values()) {
    s.refunded = refunds.get(s.intent) || 0;
    check(minor(s.refunded) && s.refunded <= s.amount);
  }
  return { through, pendingSince, sessions: [...sessions.values()] };
}

export function summarize(snapshot, days) {
  const end = new Date(snapshot.through * 1000);
  const start = days === 'all' ? 0 : Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - Number(days) + 1) / 1000;
  const customers = new Set(), daily = new Map(), currencies = new Map(), purchases = [], settlement = new Set();
  let paid = 0, refundedOrders = 0;
  for (const s of snapshot.sessions) {
    if (s.created < start || s.created >= snapshot.through) continue;
    paid++;
    if (s.refunded) refundedOrders++;
    if (s.customer) customers.add(s.customer);
    settlement.add(s.currency);
    const date = new Date(s.created * 1000).toISOString();
    const key = date.slice(0, 10);
    const day = daily.get(key) || { date: key, orders: 0, net: 0 };
    day.orders++;
    day.net += s.amount - s.refunded;
    daily.set(key, day);
    if (!s.package) continue;
    const currency = s.currency;
    const totals = currencies.get(currency) || { currency, purchases: 0, gross_cents: 0, refunded_cents: 0, net_cents: 0 };
    totals.purchases++;
    totals.gross_cents += s.amount;
    totals.refunded_cents += s.refunded;
    totals.net_cents += s.amount - s.refunded;
    currencies.set(currency, totals);
    purchases.push({ ...s.package, id: s.id, created_at: date, currency, amount_cents: s.amount, refunded_cents: s.refunded,
      net_cents: s.amount - s.refunded, status: s.refunded ? s.refunded === s.amount ? 'Refunded' : 'Partially refunded' : 'Paid' });
  }
  const currency = settlement.size === 1 ? [...settlement][0] : null;
  return {
    checked_at: end.toISOString(), currency,
    summary: { total_orders: paid, refunded_orders: refundedOrders, unique_customers: customers.size },
    daily: [...daily.values()].map(d => currency ? d : { ...d, net: null }).sort((a, b) => a.date.localeCompare(b.date)),
    print_packages: { count: purchases.length, currencies: [...currencies.values()].sort((a,b) => a.currency.localeCompare(b.currency)),
      purchases: purchases.sort((a,b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)) },
  };
}
