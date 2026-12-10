import { randomUUID } from 'node:crypto';
import { dailyLayoutForOrder, REGULAR_DAILY_LAYOUT } from './regular-order-layout.mjs';
import { orderMetadata } from '../src/services/partnerArtwork.mjs';

// This is a bounded, explicitly approved reprint, not a change to the normal queue.
// Paid regular orders from December 5 through the December 10 snapshot (Pacific).
export const APPROVED_RECALIBRATION = Object.freeze({
  version: 'regular-calibration-20261210-v4',
  from: '2026-12-05T08:00:00.000Z',
  until: '2026-12-11T08:00:00.000Z',
  snapshot: '2026-12-10T11:06:05.759108Z',
});
const config = APPROVED_RECALIBRATION;
const pathsOf = job => Array.isArray(job.storage_paths) && job.storage_paths.length ? job.storage_paths : job.storage_path ? [job.storage_path] : [];
const prefixFor = id => `${id}/${config.version}/`;
export const alreadyRegenerated = job => job?.status === 'completed' && pathsOf(job).length > 0 && pathsOf(job).every(p => p.startsWith(prefixFor(job.order_id)));
export function eligibleOrder(order) {
  const created = new Date(order.created_at).getTime();
  return ['paid','shipped'].includes(String(order.status).toLowerCase())
    && !['failed','refunded','cancelled'].includes(String(order.payment_status || '').toLowerCase())
    && created >= Date.parse(config.from) && created < Date.parse(config.until) && created <= Date.parse(config.snapshot)
    && orderMetadata(order).productType !== 'cardstock'
    && dailyLayoutForOrder(order) === REGULAR_DAILY_LAYOUT;
}
async function checked(result, message) { if (result.error) throw new Error(message); return result.data; }

export async function regenerateOne({ db, prepareOrder, cardsFromOrder, generatePdf, recalibratePdf, maxCardsPerFile, orderId, log = console.log }) {
  let stage = 'read_previous_pdf';
  try {
    const previous = await checked(await db.from('order_pdf_generations').select('*').eq('order_id', orderId).maybeSingle(), 'Could not read previous PDF');
    if (alreadyRegenerated(previous)) return { orderId, status: 'already_completed' };
    if (!previous || previous.status !== 'completed' || !previous.storage_path || !pathsOf(previous).length) {
      return { orderId, status: 'skipped', reason: 'No completed PDF to replace; normal queue is unchanged' };
    }
    stage = 'check_order';
    const original = await checked(await db.from('orders').select('*').eq('id', orderId).single(), 'Could not read order');
    if (!eligibleOrder(original)) return { orderId, status: 'skipped', reason: 'Order is outside approved scope or no longer paid' };
    stage = 'prepare_artwork';
    // The approved reprint can retain all embedded artwork and change only
    // measured PDF placements. This also recovers orders whose source refs
    // were already removed, without reconstructing or re-encoding images.
    const retained = typeof recalibratePdf === 'function';
    const order = retained ? original : await prepareOrder(original);
    if (dailyLayoutForOrder(order) !== REGULAR_DAILY_LAYOUT) return { orderId, status: 'skipped', reason: 'Prepared artwork is not regular stock' };
    const cards = retained ? Array.from({length:Number(order.quantity)},()=>({})) : cardsFromOrder(order);
    if (!cards.length || cards.length !== Number(order.quantity)) throw new Error('Card count does not match paid order');
    const parts = Math.ceil(cards.length / maxCardsPerFile);
    const prefix = prefixFor(orderId);
    const oldPaths = pathsOf(previous);
    if (retained && (Number(previous.total_cards) !== cards.length || oldPaths.length !== parts)) throw new Error('Retained PDF part/card totals do not match order');
    // Keep the complete old record and files, including its downloaded timestamp.
    stage = 'backup_previous_pdf_record';
    const backupPath = `${prefix}previous-generation.json`;
    const backup = await db.storage.from('order-pdfs').upload(backupPath, Buffer.from(JSON.stringify({ calibration: config, previous })), { contentType: 'application/json', upsert: false });
    if (backup.error && !['409','Duplicate'].includes(String(backup.error.statusCode || backup.error.code || backup.error.status))) throw new Error('Could not preserve previous PDF record');
    const runPrefix = `${prefix}${randomUUID()}/`;
    const replacements = [];
    for (let part = 0; part < parts; part++) {
      stage = `render_part_${part + 1}`;
      const partCards = cards.slice(part * maxCardsPerFile, (part + 1) * maxCardsPerFile);
      let bytes;
      if (retained) {
        stage = `download_previous_part_${part + 1}`;
        const source = await checked(await db.storage.from('order-pdfs').download(oldPaths[part]), 'Could not read previous PDF');
        stage = `recalibrate_part_${part + 1}`;
        const result = await recalibratePdf(Buffer.from(await source.arrayBuffer()), partCards.length);
        bytes = result.bytes;
        log(JSON.stringify({orderId,stage:'verified_retained_artwork',part:part+1,...result.report}));
      } else {
        bytes = await generatePdf(order, partCards, async () => {});
      }
      if (!bytes?.length || Buffer.from(bytes).subarray(0,5).toString() !== '%PDF-') throw new Error('Generated PDF is empty or invalid');
      // Preserve the existing download filename whenever the part count matches.
      const filename = oldPaths.length === parts ? oldPaths[part].split('/').at(-1) : parts === 1 ? 'print-sheet.pdf' : `order-${orderId}-part-${part + 1}-of-${parts}.pdf`;
      const nextPath = runPrefix + filename;
      stage = `upload_part_${part + 1}`;
      await checked(await db.storage.from('order-pdfs').upload(nextPath, bytes, { contentType: 'application/pdf', upsert: false }), 'PDF upload failed');
      replacements.push(nextPath);
      log(JSON.stringify({ orderId, stage: 'part_uploaded', part: part + 1, parts, bytes: bytes.length }));
    }
    stage = 'recheck_order';
    const currentOrder = await checked(await db.from('orders').select('*').eq('id', orderId).single(), 'Could not recheck order');
    if (!eligibleOrder(currentOrder)) throw new Error('Order eligibility changed; old PDF retained');
    stage = 'publish_completed_pdf';
    // Compare-and-swap: another worker cannot replace the PDF underneath this run.
    const now = new Date().toISOString();
    const updated = await checked(await db.from('order_pdf_generations').update({
      storage_path: replacements[0], storage_paths: replacements,
      total_cards: cards.length, processed_cards: cards.length, total_parts: parts, completed_parts: parts,
      completed_at: now, updated_at: now, downloaded_at: null, error_message: null,
    }).eq('order_id', orderId).eq('status','completed').eq('storage_path',previous.storage_path).select('order_id'), 'Could not publish regenerated PDF');
    if (!updated?.length) throw new Error('Previous PDF changed during rendering; replacement not published');
    return { orderId, status: 'completed', cards: cards.length, parts };
  } catch {
    // Do not print customer artwork URLs or invoke the normal failure-email path.
    return { orderId, status: 'failed', stage, previousPdfPreserved: true };
  }
}

export async function runApprovedRegeneration(deps, env = process.env) {
  const shards = Number(env.PDF_RECALIBRATION_SHARDS || 1), shard = Number(env.PDF_RECALIBRATION_SHARD || 0);
  if (!Number.isInteger(shards) || shards < 1 || shards > 12 || !Number.isInteger(shard) || shard < 0 || shard >= shards) throw new Error('Invalid regeneration shard');
  const candidates = [];
  for (let start = 0; ; start += 200) {
    // Status is rechecked per order. Stable snapshot IDs keep shard assignment
    // unchanged if an order is shipped or cancelled while another shard runs.
    const rows = await checked(await deps.db.from('orders').select('id,created_at')
      .gte('created_at',config.from).lt('created_at',config.until).lte('created_at',config.snapshot)
      .order('id',{ascending:true}).range(start,start+199), 'Could not read approved order range');
    candidates.push(...(rows || []));
    if (!rows || rows.length < 200) break;
  }
  const results = [];
  for (const [index, candidate] of candidates.entries()) {
    if (index % shards !== shard) continue;
    const result = await regenerateOne({ ...deps, orderId: candidate.id });
    results.push(result);
    console.log(JSON.stringify(result));
  }
  const summary = { version: config.version, shard, candidates: results.length, completed: results.filter(r=>r.status==='completed').length, alreadyCompleted: results.filter(r=>r.status==='already_completed').length, skipped: results.filter(r=>r.status==='skipped').length, failed: results.filter(r=>r.status==='failed').length };
  console.log(JSON.stringify({ summary }));
  return summary;
}
