import { runApprovedRegeneration } from './regenerate-regular-pdfs.mjs';
import { recalibrateRetainedPdf } from './recalibrate-retained-pdf.mjs';
import { labelOrderPdfPages } from './pdf-order-labels.mjs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { isPartnerImage, isPartnerOrder } from '../src/services/partnerArtwork.mjs';
import { createPartnerPdfArtworkClient, PartnerArtworkPendingError, PARTNER_ARTWORK_WAIT_PREFIX, partnerPdfRetryReady } from './partner-order-pdf.mjs';
import { createClient } from '@supabase/supabase-js';
import { degrees, PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { downloadOrderImage } from './download-order-image.mjs';
import { dailyLayoutForOrder, dailySlotPosition } from './regular-order-layout.mjs';
import { readPdfJobsForOrders } from './order-pdf-queue.mjs';

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GITHUB_WORKFLOW_TOKEN = process.env.GITHUB_WORKFLOW_TOKEN;
const GITHUB_REPOSITORY_NAME = process.env.GITHUB_REPOSITORY_NAME;
const CUSTOMER_APP_URL = (process.env.CUSTOMER_APP_URL || 'https://tcgplaytest.com').replace(/\/$/, '');
const ORDER_PDF_WEBHOOK_SECRET = process.env.ORDER_PDF_WEBHOOK_SECRET;
const MAX_ORDERS = Math.max(1, Number.parseInt(process.env.MAX_ORDERS || '3', 10) || 3);
const MAX_ATTEMPTS = Math.max(1, Number.parseInt(process.env.MAX_ATTEMPTS || '5', 10) || 5);
const STALE_MS = 30 * 60 * 1000;
// Match BatcherPRO's locked canvas export: 67 x 92 mm at 1,200 DPI, encoded
// with its quality-0.50 JPEG profile.
const TARGET_DPI = 1200;
const IMAGE_WIDTH = Math.ceil(67 / 25.4 * TARGET_DPI);
const IMAGE_HEIGHT = Math.ceil(92 / 25.4 * TARGET_DPI);
const IMAGE_QUALITY = 50;

class MissingImageCandidateError extends Error {}
class MissingOrderImageError extends Error {}
const partnerArtwork = createPartnerPdfArtworkClient();

const mode = process.argv[2];
if (mode && !['--sample', '--stage-order', '--regenerate-regular-20261209'].includes(mode)) throw new Error('Unknown worker option');
if (mode !== '--sample' && (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY)) {
  throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
}

const supabase = mode === '--sample' ? null : createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const mmToPt = value => value * 72 / 25.4;
const PAGE_WIDTH = mmToPt(457.2);
const PAGE_HEIGHT = mmToPt(304.8);
const CARD_WIDTH = mmToPt(67);
const CARD_HEIGHT = mmToPt(92);
const REG_MARK_X = mmToPt(7);
const REG_MARK_Y = mmToPt(60.4);
const REG_MARK_WIDTH = mmToPt(3.3);
const REG_MARK_HEIGHT = mmToPt(60);
const CARDS_PER_SHEET = 18;
// Supabase accepts at most 500 MB per object. A real 20-sheet/40-page part
// reached 518.3 MB at the required 1,200 DPI/q50 quality, so use at most 18
// duplex sheets (36 PDF pages / 324 cards) and retain some upload headroom.
const MAX_SHEETS_PER_FILE = 18;
const MAX_CARDS_PER_FILE = CARDS_PER_SHEET * MAX_SHEETS_PER_FILE;

const asArray = value => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const asObject = value => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const positiveInteger = (value, fallback = 1) => {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const imageCandidates = (value) => {
  const path = typeof value === 'string' ? value.trim() : '';
  if (!path) return [];
  if (isPartnerImage(path)) return [path];
  if (path.startsWith('data:')) return [path];
  if (/^https?:\/\//i.test(path)) return [path];
  const normalized = path
    .replace(/^\/+/, '')
    .replace(/^order-images\//i, '')
    .replace(/^storage\/v1\/object\/(?:public\/)?order-images\//i, '');
  const encoded = normalized.split('/').map(encodeURIComponent).join('/');
  return [
    `${SUPABASE_URL}/storage/v1/object/authenticated/order-images/${encoded}`,
    `${SUPABASE_URL}/storage/v1/object/public/order-images/${encoded}`,
  ];
};

const imageCandidatesFromValues = values => [...new Set(
  values.flatMap(value => imageCandidates(value)),
)];

const isBackPath = value => {
  const path = String(value || '').toLowerCase().split('?')[0];
  return /(?:^|[\/_-])back\.(?:png|jpe?g|webp|gif|avif)$/.test(path);
};

const isMaskPath = value => /mask|silver/i.test(String(value || ''));

const cardsFromOrder = order => {
  const metadata = asObject(order.metadata);
  const proMode = metadata.proMode === true || metadata.pro_mode === true;
  const deckQuantity = positiveInteger(order.deck_quantity ?? metadata.deckQuantity, 1);
  const structured = asArray(order.card_data);
  const cards = [];

  for (const rawCard of structured) {
    const card = asObject(rawCard);
    const frontValues = proMode
      ? [card.originalFrontUrl, card.originalFront, card.frontUrl, card.front]
      : [card.frontUrl, card.front, card.originalFrontUrl, card.originalFront];
    const backValues = proMode
      ? [card.originalBackUrl, card.originalBack, card.backUrl, card.back]
      : [card.backUrl, card.back, card.originalBackUrl, card.originalBack];
    const front = imageCandidatesFromValues(frontValues);
    const back = imageCandidatesFromValues(backValues);
    if (!front.length) continue;
    const copies = positiveInteger(card.quantity, 1) * deckQuantity;
    for (let copy = 0; copy < copies; copy += 1) {
      cards.push({ front, back });
    }
  }
  if (cards.length) return cards;

  const images = asArray(order.card_images)
    .filter(value => typeof value === 'string' && value.trim() && !isMaskPath(value));
  for (let index = 0; index < images.length;) {
    const front = images[index];
    if (isBackPath(front)) {
      index += 1;
      continue;
    }
    const possibleBack = images[index + 1];
    const back = possibleBack && isBackPath(possibleBack) ? possibleBack : null;
    for (let copy = 0; copy < deckQuantity; copy += 1) {
      cards.push({ front: imageCandidates(front), back: imageCandidates(back) });
    }
    index += back ? 2 : 1;
  }
  return cards;
};

const fetchImage = async urls => {
  let lastError;
  let lastMissingError;
  let sawTemporaryFailure = false;
  for (const url of urls) {
    try {
      let bytes;
      if (url.startsWith('data:')) {
        const match = url.match(/^data:[^;,]+;base64,(.+)$/s);
        if (!match) throw new MissingImageCandidateError('invalid inline image data');
        bytes = Buffer.from(match[1], 'base64');
      } else if (isPartnerImage(url)) {
        bytes = await partnerArtwork.download(url);
      } else {
        const response = await downloadOrderImage(url, {
          apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        });
        if (response.status === 404 || response.status === 410) {
          throw new MissingImageCandidateError(`missing object (HTTP ${response.status}) from ${url}`);
        }
        if (!response.ok) throw new Error(`temporary download failure (HTTP ${response.status}) from ${url}`);
        bytes = response.bytes;
      }
      if (!bytes.length) throw new MissingImageCandidateError(`empty image object from ${url}`);
      try {
        return await sharp(bytes)
          .resize({ width: IMAGE_WIDTH, height: IMAGE_HEIGHT, fit: 'fill', kernel: sharp.kernel.lanczos3 })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality: IMAGE_QUALITY })
          .toBuffer();
      } catch (error) {
        // A decoder/resize failure is not proof that the customer's file is
        // missing: unsupported formats and renderer resource limits also fail.
        // Keep this an operational failure rather than requesting a re-upload.
        throw new Error(`image processing failed for ${url}: ${error.message}`);
      }
    } catch (error) {
      lastError = error;
      if (error instanceof MissingImageCandidateError) lastMissingError = error;
      else sawTemporaryFailure = true;
    }
  }
  if (!sawTemporaryFailure && lastMissingError) {
    throw new MissingOrderImageError(`Order card image is missing or invalid after checking ${urls.length} source(s): ${lastMissingError.message}`);
  }
  throw new Error(`Could not prepare an order image because of a temporary download or processing failure after trying ${urls.length} source(s): ${lastError?.message || 'no usable URL'}`);
};

const drawRegistrationBar = (page, isBackPage, layout) => {
  const top = isBackPage ? PAGE_HEIGHT - REG_MARK_Y - REG_MARK_HEIGHT + mmToPt(layout.backShiftY) : REG_MARK_Y;
  page.drawRectangle({
    x: REG_MARK_X + (isBackPage ? mmToPt(layout.backShiftX) : 0),
    y: PAGE_HEIGHT - top - REG_MARK_HEIGHT,
    width: REG_MARK_WIDTH,
    height: REG_MARK_HEIGHT,
    color: rgb(0, 0, 0),
  });
};

const generatePdf = async (order, cards, onProgress) => {
  const layout = dailyLayoutForOrder(order);
  const position = index => {
    const { x, top } = dailySlotPosition(index, layout);
    return { x: mmToPt(x), y: PAGE_HEIGHT - mmToPt(top) - CARD_HEIGHT };
  };
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const imageCache = new Map();
  const labelObstacles = [];
  let processed = 0;

  const embed = async urls => {
    const key = urls.join('|');
    if (!imageCache.has(key)) imageCache.set(key, await pdf.embedJpg(await fetchImage(urls)));
    return imageCache.get(key);
  };

  for (let offset = 0; offset < cards.length; offset += CARDS_PER_SHEET) {
    const sheet = cards.slice(offset, offset + CARDS_PER_SHEET);
    const frontPage = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    drawRegistrationBar(frontPage, false, layout);
    const frontObstacles = [{ x: 7, y: 60.4, width: 3.3, height: 60 }];
    labelObstacles.push(frontObstacles);
    for (let index = 0; index < sheet.length; index += 1) {
      const { x, y } = position(index);
      frontObstacles.push({ x: x / mmToPt(1), y: (PAGE_HEIGHT - y - CARD_HEIGHT) / mmToPt(1), width: 67, height: 92 });
      frontPage.drawImage(await embed(sheet[index].front), { x, y, width: CARD_WIDTH, height: CARD_HEIGHT });
      frontPage.drawRectangle({ x, y, width: CARD_WIDTH, height: CARD_HEIGHT, borderWidth: 0.1, borderColor: rgb(.78, .78, .78) });
      processed += 1;
      if (processed % 6 === 0) await onProgress(processed);
    }
    if (sheet.some(card => card.back.length)) {
      const backPage = pdf.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
      drawRegistrationBar(backPage, true, layout);
      const backObstacles = [{ x: 7 + layout.backShiftX, y: 184.4 + layout.backShiftY, width: 3.3, height: 60 }];
      labelObstacles.push(backObstacles);
      for (let index = 0; index < sheet.length; index += 1) {
        const card = sheet[index];
        if (!card.back.length) continue;
        // Reflect the calibrated front position vertically for short-edge
        // duplex. Do not mirror/re-index offsets on the back or negate X.
        const { x: frontX, y: frontY } = position(index);
        // UI shift Y is positive down; PDF coordinates are positive up.
        const x = frontX + mmToPt(layout.backShiftX);
        const y = PAGE_HEIGHT - frontY - CARD_HEIGHT - mmToPt(layout.backShiftY);
        backObstacles.push({ x: x / mmToPt(1), y: (PAGE_HEIGHT - y - CARD_HEIGHT) / mmToPt(1), width: 67, height: 92 });
        backPage.drawImage(await embed(card.back), {
          x: x + CARD_WIDTH, y: y + CARD_HEIGHT, width: CARD_WIDTH, height: CARD_HEIGHT, rotate: degrees(180),
        });
        backPage.drawRectangle({ x, y, width: CARD_WIDTH, height: CARD_HEIGHT, borderWidth: 0.1, borderColor: rgb(.78, .78, .78) });
      }
    }
  }
  await onProgress(cards.length);
  labelOrderPdfPages(pdf, font, order.customer_name, labelObstacles);
  return pdf.save();
};

const updateJob = async (orderId, changes) => {
  const { error } = await supabase.from('order_pdf_generations').update({
    ...changes,
    updated_at: new Date().toISOString(),
  }).eq('order_id', orderId);
  if (error) throw error;
};


const backfillMissingJobs = async () => {
  const { data: paidOrders, error: ordersError } = await supabase
    .from('orders').select('id,metadata').ilike('status', 'paid').order('created_at', { ascending: true }).limit(1000);
  if (ordersError) throw ordersError;
  if (!paidOrders?.length) return;
  const ids = paidOrders.map(order => order.id);
  if (!ids.length) return;
  const existing = await readPdfJobsForOrders(supabase, ids, { select: 'order_id' });
  const existingIds = new Set((existing || []).map(job => job.order_id));
  const missing = ids.filter(id => !existingIds.has(id)).map(order_id => ({ order_id, status: 'processing' }));
  if (missing.length) {
    const { error } = await supabase.from('order_pdf_generations').insert(missing);
    if (error) throw error;
    console.log(`Queued ${missing.length} previously unqueued paid order(s).`);
  }
};

const findJobs = async () => {
  // Follow order creation time, not job update time. Backfilled generation rows
  // can share nearly identical timestamps, so ordering the jobs themselves does
  // not reliably prioritize the newest customer orders.
  const { data: recentOrders, error: ordersError } = await supabase.from('orders')
    .select('id, created_at, metadata').ilike('status', 'paid')
    .order('created_at', { ascending: false }).limit(1000);
  if (ordersError) throw ordersError;
  if (!recentOrders?.length) return [];
  const recentIds = recentOrders.map(order => order.id);
  if (!recentIds.length) return [];
  const data = await readPdfJobsForOrders(supabase, recentIds, { maxAttempts: MAX_ATTEMPTS });
  const jobsByOrderId = new Map((data || []).map(job => [job.order_id, job]));
  const cutoff = Date.now() - STALE_MS;
  return recentIds
    .map(orderId => jobsByOrderId.get(orderId))
    .filter(job => job && partnerPdfRetryReady(job) && (
      job.status === 'failed' || !job.started_at || new Date(job.started_at).getTime() < cutoff || Number(job.processed_cards || 0) === 0
    ))
    .slice(0, MAX_ORDERS);
};

const processJob = async job => {
  // A job may have completed after findJobs() read the queue (for example, if
  // another worker finished it). Re-check immediately before doing any work so
  // an existing completed PDF is never regenerated or overwritten.
  const { data: currentJob, error: currentJobError } = await supabase
    .from('order_pdf_generations')
    .select('status')
    .eq('order_id', job.order_id)
    .maybeSingle();
  if (currentJobError) throw currentJobError;
  if (!currentJob || currentJob.status === 'completed') {
    console.log(`Skipping ${job.order_id}: PDF is already completed.`);
    return;
  }

  const startedAt = new Date().toISOString();
  await updateJob(job.order_id, {
    status: 'processing', error_message: null, started_at: startedAt,
    attempt_count: Number(job.attempt_count || 0) + 1,
  });
  try {
    const { data: storedOrder, error } = await supabase.from('orders').select('*').eq('id', job.order_id).single();
    if (error) throw error;
    const order = await partnerArtwork.prepareOrder(storedOrder);
    if (String(order.status || '').toLowerCase() !== 'paid') throw new Error('Order is no longer paid.');
    const cards = cardsFromOrder(order);
    if (!cards.length) throw new Error('Order has no printable cards.');
    const totalParts = Math.ceil(cards.length / MAX_CARDS_PER_FILE);
    const storagePaths = [];
    await updateJob(order.id, {
      total_cards: cards.length, processed_cards: 0, total_parts: totalParts,
      completed_parts: 0, storage_path: null, storage_paths: [],
    });
    console.log(`Generating ${order.id}: ${cards.length} card(s) in ${totalParts} file part(s).`);
    for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
      const partStart = partIndex * MAX_CARDS_PER_FILE;
      const partCards = cards.slice(partStart, partStart + MAX_CARDS_PER_FILE);
      const updateProgress = async partProcessed => updateJob(order.id, {
        processed_cards: Math.min(cards.length, partStart + partProcessed),
      });
      const bytes = await generatePdf(order, partCards, updateProgress);
      console.log(`Generated part ${partIndex + 1}/${totalParts}: ${(bytes.length / 1024 / 1024).toFixed(1)} MB at ${TARGET_DPI} DPI/q${IMAGE_QUALITY}.`);
      const storagePath = totalParts === 1
        ? `${order.id}/print-sheet.pdf`
        : `${order.id}/order-${order.id}-part-${partIndex + 1}-of-${totalParts}.pdf`;
      const { error: uploadError } = await supabase.storage.from('order-pdfs')
        .upload(storagePath, bytes, { contentType: 'application/pdf', upsert: true });
      if (uploadError) throw uploadError;
      storagePaths.push(storagePath);
      await updateJob(order.id, {
        storage_path: storagePaths[0], storage_paths: storagePaths,
        processed_cards: Math.min(cards.length, partStart + partCards.length),
        completed_parts: partIndex + 1,
      });
    }
    await updateJob(order.id, {
      status: 'completed', storage_path: storagePaths[0], storage_paths: storagePaths,
      processed_cards: cards.length, total_cards: cards.length, total_parts: totalParts, completed_parts: totalParts,
      completed_at: new Date().toISOString(), error_message: null, repair_required: false,
    });
    console.log(`Completed ${order.id}.`);
  } catch (error) {
    if (error instanceof PartnerArtworkPendingError) {
      await updateJob(job.order_id, {
        status: 'processing', started_at: startedAt, processed_cards: 0,
        attempt_count: Number(job.attempt_count || 0),
        error_message: `${PARTNER_ARTWORK_WAIT_PREFIX} ${error.message}`,
        repair_required: false,
      });
      console.log(`Waiting for partner artwork for ${job.order_id}.`);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    const repairRequired = error instanceof MissingOrderImageError;
    const nextAttemptCount = Number(job.attempt_count || 0) + 1;
    const finalAttemptFailed = nextAttemptCount >= MAX_ATTEMPTS;
    await updateJob(job.order_id, {
      status: 'failed', error_message: `${repairRequired && finalAttemptFailed ? '[confirmed-missing-artwork] ' : ''}${message}`.slice(0, 1000),
      repair_required: repairRequired && finalAttemptFailed,
    });
    // Only verified missing/empty sources may trigger customer recovery.
    if (repairRequired && finalAttemptFailed && ORDER_PDF_WEBHOOK_SECRET) {
      try {
        const response = await fetch(`${CUSTOMER_APP_URL}/api/internal/order-image-failure`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-secret': ORDER_PDF_WEBHOOK_SECRET },
          body: JSON.stringify({ orderId: job.order_id }),
        });
        if (!response.ok) throw new Error(`Notification returned HTTP ${response.status}`);
      } catch (notificationError) { console.error(`Artwork notification failed: ${notificationError.message}`); }
    }
    console.error(`Failed ${job.order_id}: ${message}`);
  }
};

const dispatchContinuation = async () => {
  if (!GITHUB_WORKFLOW_TOKEN || !GITHUB_REPOSITORY_NAME) {
    console.log('Continuation dispatch is unavailable outside GitHub Actions.');
    return;
  }
  const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY_NAME}/dispatches`, {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${GITHUB_WORKFLOW_TOKEN}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({ event_type: 'order_pdf_continue' }),
  });
  if (!response.ok) throw new Error(`Could not dispatch the next PDF batch (HTTP ${response.status}).`);
  console.log('Queued the next GitHub Actions batch.');
};

if (mode === '--sample') {
  const count = Number(process.argv[4] || 52);
  if (!Number.isInteger(count) || count < 1 || count > 324) throw new Error('Sample count must be 1-324');
  const finish = process.argv[5] || 'standard';
  if (!['standard', 'silver'].includes(finish)) throw new Error('Sample finish must be standard or silver');
  const images = await Promise.all(Array.from({ length: 18 }, async (_, slot) => {
    const image = async side => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="670" height="920"><rect width="670" height="920" fill="white"/><rect x="5" y="5" width="660" height="910" fill="none" stroke="black" stroke-width="2"/><path d="M235 460h200M335 360v200M235 30h200M335 0v80M235 890h200M335 840v80M0 360v200M0 460h80M670 360v200M590 460h80" stroke="black" stroke-width="2"/><g font-family="sans-serif" text-anchor="middle" fill="black"><text x="335" y="135" font-size="35">TOP - ${side}</text><text x="335" y="260" font-size="40">SLOT ${String(slot + 1).padStart(2, '0')}</text><text x="335" y="620" font-size="26">R${Math.floor(slot / 6) + 1} C${slot % 6 + 1}</text><text x="335" y="705" font-size="24">67 x 92 mm</text><text x="335" y="760" font-size="22">PROVISIONAL CALIBRATION</text><text x="335" y="800" font-size="20">NOT A CUSTOMER ORDER</text></g></svg>`;
      const bytes = await sharp(Buffer.from(svg)).png().toBuffer();
      return ['data:image/png;base64,' + bytes.toString('base64')];
    };
    return { front: await image('FRONT'), back: await image('BACK') };
  }));
  const cards = Array.from({ length: count }, (_, index) => images[index % 18]);
  const order = { customer_name: `PROVISIONAL ${finish.toUpperCase()} - PRINT AT 100% / SHORT-EDGE DUPLEX`, card_data: [{ finish }] };
  await writeFile(process.argv[3], await generatePdf(order, cards, async () => {}), { flag: 'wx' });
} else if (mode === '--stage-order') {
  const id = process.argv[3];
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id || '')) throw new Error('Supply one order UUID');
  const { data: job, error: jobError } = await supabase.from('order_pdf_generations').select('status').eq('order_id', id).single();
  if (jobError) throw jobError;
  if (job.status !== 'completed') throw new Error('Only completed orders can be staged');
  const { data: order, error } = await supabase.from('orders').select('*').eq('id', id).single();
  if (error) throw error;
  if (isPartnerOrder(order)) throw new Error('Staging completed partner PDFs requires a separately approved partner reprint.');
  const cards = cardsFromOrder(order);
  if (!cards.length) throw new Error('No printable cards');
  const root = resolve('staged-order-pdfs');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, id + '-'));
  const count = Math.ceil(cards.length / MAX_CARDS_PER_FILE);
  for (let part = 0; part < count; part++) {
    const bytes = await generatePdf(order, cards.slice(part * MAX_CARDS_PER_FILE, (part + 1) * MAX_CARDS_PER_FILE), async () => {});
    const name = count === 1 ? 'print-sheet.pdf' : 'order-' + id + '-part-' + (part + 1) + '-of-' + count + '.pdf';
    await writeFile(join(directory, name), bytes, { flag: 'wx' });
  }
  console.log('All parts staged locally for review:', directory);
} else if (mode === '--regenerate-regular-20261209') {
  const result = await runApprovedRegeneration({ db: supabase, prepareOrder: order => partnerArtwork.prepareOrder(order), cardsFromOrder, generatePdf, recalibratePdf: recalibrateRetainedPdf, maxCardsPerFile: MAX_CARDS_PER_FILE });
  if (result.failed) process.exitCode = 1;
} else {
  await backfillMissingJobs();
  const jobs = await findJobs();
  console.log(`Found ${jobs.length} PDF job(s) for this run.`);
  for (const job of jobs) await processJob(job);
  const remainingJobs = await findJobs();
  if (remainingJobs.length) await dispatchContinuation();
}
