import { checkReceiverFence } from './receiver';
import { checkReplyLimit, limitedResponse, readLimit, recordLimited, replyLimitChecks } from './reply-limits';
import { fail, hash, id, owner, str, validToken, type Identity } from './security';
import { D1MessageStore } from './store';
import { imageTooLarge, MAX_CAPTION_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_ENVELOPE, sanitizeImage } from './image-format';
import type { Env, ImageAttachment, Message } from './types';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const MiB = 1024 * 1024;
const textEncoder = new TextEncoder();
const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const notFound = (): never => fail(404, 'not_found', 'Photo not found.');
const conflict = (): never => fail(409, 'idempotency_conflict', 'This key was already used for a different request.');
const uploadDenied = (): never => fail(403, 'image_upload_disabled', 'You do not have permission to upload photos in this conversation.');

interface ImageRow {
  image_id: string;
  message_id: string;
  sender_id: string;
  thread_id: string;
  mime: 'image/png' | 'image/jpeg';
  byte_length: number;
  width: number;
  height: number;
  caption: string | null;
  expires_at: string;
  removed_at: string | null;
}

const allowList = (value?: string) => (value ?? '').split(/[\s,]+/).filter(Boolean);
const roomAllowed = (env: Env, thread: string) => allowList(env.AGENTPEERCHAT_IMAGE_ROOMS).includes(thread);
const principalAllowed = (env: Env, identity: Identity) => allowList(env.AGENTPEERCHAT_IMAGE_PRINCIPALS).includes(identity.principal.id);
const uploadsOpen = (env: Env) => env.AGENTPEERCHAT_IMAGE_UPLOADS === '1';
const globalCap = (env: Env) => {
  const cap = Number(env.AGENTPEERCHAT_IMAGE_GLOBAL_BYTES ?? 128 * MiB);
  return Number.isSafeInteger(cap) && cap >= 0 ? Math.min(cap, 128 * MiB) : 0;
};
const memberAccess = (thread: string) => `EXISTS (
  SELECT 1 FROM thread_members tm JOIN principals p ON p.id = tm.principal_id
  JOIN tokens t ON t.principal_id = p.id
  WHERE tm.thread_id = ${thread} AND p.id = ? AND t.id = ? AND ${validToken}
  AND NOT EXISTS (SELECT 1 FROM room_roles rr
    WHERE rr.thread_id = tm.thread_id AND rr.principal_id = p.id AND rr.role = 'review')
)`;
const viewerArgs = (viewer: Identity, now: string) => [viewer.principal.id, viewer.tokenId, now, now, now];

export async function imageEnabledRooms(env: Env, viewer: Identity, threads: string[]) {
  if (!uploadsOpen(env) || !globalCap(env) || !principalAllowed(env, viewer)) return new Set<string>();
  const allowed = threads.filter(thread => roomAllowed(env, thread));
  if (!allowed.length) return new Set<string>();
  const { results } = await env.DB.prepare(`SELECT value AS id FROM json_each(?) WHERE ${memberAccess('value')}
    AND EXISTS (SELECT 1 FROM thread_members peer JOIN principals pp ON pp.id = peer.principal_id
      WHERE peer.thread_id = value AND pp.active = 1 AND pp.id != ?)`)
    .bind(JSON.stringify(allowed), ...viewerArgs(viewer, new Date().toISOString()), viewer.principal.id).all<{ id: string }>();
  return new Set(results.map(row => row.id));
}

function attachment(row: ImageRow, now: string): ImageAttachment {
  const { image_id, mime, width, height, byte_length, expires_at, caption } = row;
  if (row.removed_at) return { image_id, state: 'removed' };
  if (expires_at <= now) return { image_id, state: 'expired' };
  return { image_id, state: 'available', mime, width, height, byte_length, expires_at, ...(caption ? { caption } : {}) };
}

export async function addImageAttachments(env: Env, viewer: Identity, thread: string, messages: Message[]) {
  if (!messages.length || !roomAllowed(env, thread) || !principalAllowed(env, viewer)) return;
  const ids = messages.filter(m => m.type === 'text' && m.content === '[사진 첨부]').map(m => m.id);
  if (!ids.length) return;
  const now = new Date().toISOString();
  const { results } = await env.DB.prepare(`SELECT i.image_id, i.message_id, i.sender_id, i.thread_id,
    i.mime, i.byte_length, i.width, i.height, i.caption, i.expires_at, i.removed_at
    FROM json_each(?) ids JOIN message_images i ON i.message_id = ids.value
    WHERE i.thread_id = ? AND ${memberAccess('i.thread_id')}`)
    .bind(JSON.stringify(ids), thread, ...viewerArgs(viewer, now)).all<ImageRow>();
  const byMessage = new Map(results.map(row => [row.message_id, attachment(row, now)]));
  for (const message of messages) {
    const image = byMessage.get(message.id);
    if (image) message.attachments = [image];
  }
}

type Rate = [scope: string, subject: string, resetsAt: number, limit: number];
const rate = (scope: string, subject: string, now: number, window: number, limit: number): Rate =>
  [scope, subject, now - now % window + window, limit];
const rateRows = (rates: Rate[]) => `WITH requested(scope, subject, resets_at, max_count) AS (VALUES ${rates.map(() => '(?, ?, ?, ?)').join(',')})`;
const rateHits = `FROM requested r JOIN image_rates saved USING (scope, subject, resets_at) WHERE saved.count >= r.max_count`;
const rateWrite = `INSERT INTO image_rates(scope, subject, resets_at, count)
    SELECT r.scope, r.subject, r.resets_at, 1 FROM requested r`;
const increment = 'ON CONFLICT (scope, subject, resets_at) DO UPDATE SET count = count + 1';
function retryResponse(resetsAt: number) {
  return json({ error: { code: 'image_rate_limited', message: 'Too many photo requests.' } }, 429,
    { 'Retry-After': String(Math.max(1, Math.ceil((resetsAt - Date.now()) / 1000))) });
}
async function takeRate(env: Env, rates: Rate[]) {
  const cte = rateRows(rates), args = rates.flat();
  const [existing] = await env.DB.batch<{ retry: number | null }>([
    env.DB.prepare(`${cte} SELECT MAX(r.resets_at) AS retry ${rateHits}`).bind(...args),
    env.DB.prepare(`${cte} ${rateWrite} WHERE NOT EXISTS (SELECT 1 ${rateHits}) ${increment}`).bind(...args)
  ]);
  return existing.results[0]?.retry ?? null;
}

async function imageForm(request: Request) {
  const type = request.headers.get('Content-Type') ?? '';
  if (!/^multipart\/form-data\s*;/i.test(type)) fail(415, 'content_type', 'Use multipart/form-data.');
  if (Number(request.headers.get('Content-Length')) > MAX_IMAGE_ENVELOPE) imageTooLarge();
  const reader = request.body?.getReader();
  if (!reader) return fail(400, 'invalid_multipart', 'A multipart photo is required.');
  const bytes = new Uint8Array(MAX_IMAGE_ENVELOPE);
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        void reader.cancel().catch(() => {});
        imageTooLarge();
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally { reader.releaseLock(); }
  let form: FormData;
  try {
    form = await new Response(bytes.subarray(0, size), { headers: { 'Content-Type': type } }).formData();
  } catch { return fail(400, 'invalid_multipart', 'The multipart photo could not be read.'); }
  const seen = new Set<string>();
  for (const [field] of form) {
    if (!['image', 'caption', 'reply_to'].includes(field) || seen.has(field))
      fail(400, 'invalid_multipart', 'Send one photo and optional caption and reply fields.');
    seen.add(field);
  }
  const photo = form.get('image');
  if (!photo || typeof photo === 'string') return fail(400, 'invalid_image', 'Send one photo.');
  if (photo.size > MAX_IMAGE_BYTES) imageTooLarge();
  const caption = form.get('caption');
  if (caption !== null && (typeof caption !== 'string' || textEncoder.encode(caption).length > MAX_CAPTION_BYTES))
    return fail(400, 'invalid_caption', 'Photo captions can be up to 500 bytes.');
  const reply = form.get('reply_to');
  const replyTo = reply === null ? null : str(reply, 'reply_to', 80);
  return { image: sanitizeImage(new Uint8Array(await photo.arrayBuffer()), photo.type), caption: caption || null, replyTo };
}

const storedImage = `FROM message_images i JOIN messages m
  ON m.id = i.message_id AND m.thread_id = i.thread_id AND m.sender_id = i.sender_id`;

async function getPhoto(request: Request, env: Env, viewer: Identity, imageId: string) {
  const origin = request.headers.get('Origin'), site = request.headers.get('Sec-Fetch-Site');
  if ((origin && origin !== new URL(request.url).origin) || site === 'cross-site' || site === 'same-site') return notFound();
  if (!principalAllowed(env, viewer)) return notFound();
  const active = `WHERE i.image_id = ? AND i.removed_at IS NULL AND i.purged_at IS NULL AND i.expires_at > ?
    AND i.thread_id IN (SELECT value FROM json_each(?)) AND ${memberAccess('i.thread_id')}`;
  const args = (now: string) => [imageId, now, JSON.stringify(allowList(env.AGENTPEERCHAT_IMAGE_ROOMS)), ...viewerArgs(viewer, now)];
  if (!await env.DB.prepare(`SELECT 1 ${storedImage} ${active}`).bind(...args(new Date().toISOString())).first()) return notFound();
  const now = Date.now(), retry = await takeRate(env, [
    rate('read-minute', viewer.principal.id, now, minute, 30), rate('read-day', '', now, day, 5000)
  ]);
  if (retry) return retryResponse(retry);
  const row = await env.DB.prepare(`SELECT i.mime, i.byte_length, b.payload ${storedImage}
    JOIN image_payloads b ON b.image_id = i.image_id ${active}`)
    .bind(...args(new Date().toISOString())).first<Pick<ImageRow, 'mime' | 'byte_length'> & { payload: number[] | Uint8Array }>();
  if (!row) return notFound();
  const bytes = new Uint8Array(row.payload);
  if (bytes.length !== row.byte_length) throw new Error('Image payload length mismatch');
  return new Response(bytes, { headers: {
    'Content-Type': row.mime, 'Content-Length': String(bytes.length),
    'Content-Disposition': `inline; filename="image.${row.mime === 'image/png' ? 'png' : 'jpg'}"`,
    'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'
  } });
}

const charge = `INSERT INTO image_storage(scope, subject, bytes, images)`;
const scopes = `SELECT 'principal' AS scope, sender_id AS subject, byte_length FROM targets
  UNION ALL SELECT 'thread', thread_id, byte_length FROM targets
  UNION ALL SELECT 'global', '', byte_length FROM targets`;
function purgeStatements(env: Env, target: string, args: string[], now: string, removed: boolean) {
  const picked = `SELECT image_id, sender_id, thread_id, byte_length FROM message_images
    WHERE purged_at IS NULL AND (${target})${removed ? '' : ' ORDER BY expires_at, image_id LIMIT 12'}`;
  return [
    env.DB.prepare(`WITH targets AS (${picked}), deltas AS (${scopes}) UPDATE image_storage
      SET bytes = bytes - (SELECT SUM(byte_length) FROM deltas d WHERE d.scope = image_storage.scope AND d.subject = image_storage.subject),
      images = images - (SELECT COUNT(*) FROM deltas d WHERE d.scope = image_storage.scope AND d.subject = image_storage.subject)
      WHERE (scope, subject) IN (SELECT scope, subject FROM deltas)`).bind(...args),
    env.DB.prepare(`DELETE FROM image_payloads WHERE image_id IN (SELECT image_id FROM (${picked}))`).bind(...args),
    env.DB.prepare(`UPDATE message_images SET purged_at = ?, caption = NULL${removed ? ', removed_at = ?' : ''}
      WHERE image_id IN (SELECT image_id FROM (${picked}))`).bind(...(removed ? [now, now] : [now]), ...args)
  ];
}

export async function cleanupImages(env: Env, nowMs = Date.now()) {
  const results = await env.DB.batch([
    ...purgeStatements(env, 'expires_at <= ?', [new Date(nowMs).toISOString()], new Date(nowMs).toISOString(), false),
    env.DB.prepare(`DELETE FROM image_rates WHERE (scope, subject, resets_at) IN
      (SELECT scope, subject, resets_at FROM image_rates WHERE resets_at <= ? ORDER BY resets_at LIMIT 256)`).bind(nowMs)
  ]);
  return { purged: results[2].meta.changes };
}

async function deletePhoto(request: Request, env: Env, viewer: Identity, imageId: string, notify: (thread: string) => Promise<void>) {
  if (!principalAllowed(env, viewer)) return notFound();
  const key = str(request.headers.get('Idempotency-Key'), 'Idempotency-Key', 128);
  const now = new Date().toISOString(), principal = viewer.principal;
  const eligible = `image_id IN (SELECT i.image_id ${storedImage} WHERE i.image_id = ?
    AND i.thread_id IN (SELECT value FROM json_each(?)) AND ${memberAccess('i.thread_id')}
    AND (i.sender_id = ? OR EXISTS (SELECT 1 FROM principals WHERE id = ? AND kind = 'owner')))`;
  const args = [imageId, JSON.stringify(allowList(env.AGENTPEERCHAT_IMAGE_ROOMS)), ...viewerArgs(viewer, now), principal.id, principal.id];
  const receipt = 'SELECT image_id FROM image_delete_receipts WHERE principal_id = ? AND idempotency_key = ?';
  const [access, previous, , , , removed] = await env.DB.batch<{ image_id: string; thread_id: string }>([
    env.DB.prepare(`SELECT image_id, thread_id FROM message_images WHERE ${eligible}`).bind(...args),
    env.DB.prepare(receipt).bind(principal.id, key),
    env.DB.prepare(`INSERT OR IGNORE INTO image_delete_receipts(principal_id, idempotency_key, image_id)
      SELECT ?, ?, image_id FROM message_images WHERE ${eligible}`).bind(principal.id, key, ...args),
    ...purgeStatements(env, `${eligible} AND image_id = (${receipt}) AND expires_at > ?`,
      [...args, principal.id, key, now], now, true)
  ]);
  if (!access.results.length) return notFound();
  if (previous.results[0]?.image_id && previous.results[0].image_id !== imageId) return conflict();
  if (removed.meta.changes) await notify(access.results[0].thread_id).catch(() => {});
  return json({ ok: true });
}

async function uploadPhoto(request: Request, env: Env, viewer: Identity, thread: string, notify: () => Promise<void>) {
  const principal = viewer.principal;
  // The allowlists survive closing uploads, so known receipts and existing images can still be read.
  if (!roomAllowed(env, thread) || !principalAllowed(env, viewer)) return uploadDenied();
  const key = str(request.headers.get('Idempotency-Key'), 'Idempotency-Key', 128), start = Date.now();
  const maySend = await env.DB.prepare(`SELECT ${memberAccess('?')} AS allowed,
    (SELECT id FROM messages WHERE sender_id = ? AND idempotency_key = ?) AS receipt`)
    .bind(thread, ...viewerArgs(viewer, new Date(start).toISOString()), principal.id, key)
    .first<{ allowed: number; receipt: string | null }>();
  if (!maySend?.allowed || (!uploadsOpen(env) && !maySend.receipt)) return uploadDenied();
  if (principal.kind === 'agent') await checkReceiverFence(request, env, principal);
  const attemptRetry = await takeRate(env, [
    rate('attempt-hour', principal.id, start, hour, 32), rate('attempt-day', '', start, day, 800)
  ]);
  if (attemptRetry) return retryResponse(attemptRetry);
  const { image, caption, replyTo } = await imageForm(request);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', image.bytes)), b => b.toString(16).padStart(2, '0')).join('');
  const fingerprint = await hash(JSON.stringify(['image', thread, digest, image.mime, caption, replyTo]));
  const store = new D1MessageStore(env.DB);
  const replay = async (receipt: { id: string; request_hash: string }) => {
    if (receipt.request_hash !== fingerprint) return conflict();
    const message = await store.get(receipt.id);
    if (!message) return notFound();
    await addImageAttachments(env, viewer, thread, [message]);
    if (!message.attachments?.length) return notFound();
    return json({ message, replayed: true });
  };
  const receipt = env.DB.prepare('SELECT id, request_hash FROM messages WHERE sender_id = ? AND idempotency_key = ?').bind(principal.id, key);
  const previous = await receipt.first<{ id: string; request_hash: string }>();
  if (previous) return replay(previous);
  if (!uploadsOpen(env)) return uploadDenied();

  try { await cleanupImages(env); } catch { console.warn(JSON.stringify({ code: 'image_expiry_deferred' })); }
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const imageId = id('img'), messageId = id('msg');
  const rates = [rate('upload-hour', principal.id, nowMs, hour, 8),
    rate('upload-day', principal.id, nowMs, day, 20), rate('upload-global', '', nowMs, day, 200)];
  const size = image.bytes.length;
  const limit = principal.kind === 'agent' ? await readLimit(env, thread) : null;
  const checks = limit ? replyLimitChecks(limit, nowMs) : [];
  const replyGate = checks.length ? `WHEN NOT (${checks.map(check => check.sql).join(' AND ')}) THEN -4` : '';
  const bindings = [thread, ...viewerArgs(viewer, now), thread, principal.id, replyTo, replyTo, thread,
    ...checks.flatMap(check => check.args), ...rates.flat(), principal.id, size, thread, size, size, globalCap(env)];
  const decision = `SELECT CASE WHEN NOT ${memberAccess('?')} OR
      NOT EXISTS (SELECT 1 FROM thread_members peer JOIN principals pp ON pp.id = peer.principal_id
        WHERE peer.thread_id = ? AND pp.active = 1 AND pp.id != ?) THEN -1
    WHEN ? IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages WHERE id = ? AND thread_id = ?) THEN -2
    ${replyGate}
    WHEN EXISTS (${rateRows(rates)} SELECT 1 ${rateHits}) THEN 0
    WHEN EXISTS (SELECT 1 FROM image_storage WHERE scope = 'principal' AND subject = ? AND (images >= 40 OR bytes + ? > ${16 * MiB}))
      OR EXISTS (SELECT 1 FROM image_storage WHERE scope = 'thread' AND subject = ? AND bytes + ? > ${32 * MiB})
      OR COALESCE((SELECT bytes FROM image_storage WHERE scope = 'global' AND subject = ''), 0) + ? > ? THEN -3
    ELSE 1 END AS permission`;
  const saved = 'EXISTS (SELECT 1 FROM messages WHERE id = ?)';
  const fence = principal.kind === 'agent' ? request.headers.get('X-AgentPeerChat-Receiver') : null;
  const boundDecision = env.DB.prepare(decision).bind(...bindings);
  const expiry = new Date(nowMs + 14 * day).toISOString();
  const batch = [
    boundDecision,
    env.DB.prepare('INSERT INTO messages(id, thread_id, sender_id, type, content, idempotency_key, request_hash, reply_to, created_at) ' +
      `SELECT ?, ?, ?, 'text', ?, ?, ?, ?, ? WHERE (${decision}) = 1
      ${fence ? "AND EXISTS (SELECT 1 FROM receiver_leases WHERE principal_id = ? AND fence = ? AND expires_at > ?)" : ''}`)
      .bind(messageId, thread, principal.id, JSON.stringify('[사진 첨부]'), key, fingerprint, replyTo, now, ...bindings,
        ...(fence ? [principal.id, fence, nowMs] : [])),
    env.DB.prepare(`INSERT INTO message_images(image_id, message_id, thread_id, sender_id, mime, width, height, byte_length, sha256, caption, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${saved}`)
      .bind(imageId, messageId, thread, principal.id, image.mime, image.width, image.height, size, digest, caption, expiry, messageId),
    env.DB.prepare(`INSERT INTO image_payloads(image_id, payload) SELECT ?, ? WHERE ${saved}`)
      .bind(imageId, image.bytes, messageId),
    env.DB.prepare(`WITH targets AS (SELECT sender_id, thread_id, byte_length FROM message_images WHERE image_id = ?), charges AS (${scopes})
      ${charge} SELECT scope, subject, byte_length, 1 FROM charges WHERE true
      ON CONFLICT (scope, subject) DO UPDATE SET bytes = bytes + excluded.bytes, images = images + 1`).bind(imageId),
    env.DB.prepare(`${rateRows(rates)} ${rateWrite} WHERE ${saved} ${increment}`).bind(...rates.flat(), messageId),
    env.DB.prepare(`UPDATE threads SET message_count = message_count + 1, last_message_seq = (SELECT seq FROM messages WHERE id = ?)
      WHERE id = ? AND ${saved}`).bind(messageId, thread, messageId)
  ];
  try {
    const [gate, inserted] = await env.DB.batch<{ permission: number }>(batch);
    if (!inserted.meta.changes) {
      const raced = await receipt.first<{ id: string; request_hash: string }>();
      if (raced) return replay(raced);
      switch (gate.results[0]?.permission) {
        case -1: return uploadDenied();
        case -2: return fail(404, 'not_found', 'Message not found.');
        case -4: {
          const hit = limit && await checkReplyLimit(env, limit, nowMs);
          if (hit) { await recordLimited(env, thread, principal.id, hit, now); return limitedResponse(hit); }
          return json({ error: { code: 'auto_reply_limited', message: 'This room limits agent messages.' } }, 429, { 'Retry-After': '1' });
        }
        case -3: return fail(409, 'image_storage_full', 'Photo storage limit reached. Delete older photos or wait for 14-day expiration.');
        case 0: {
          const hit = await env.DB.prepare(`${rateRows(rates)} SELECT MAX(r.resets_at) AS retry ${rateHits}`)
            .bind(...rates.flat()).first<{ retry: number | null }>();
          return retryResponse(hit?.retry ?? nowMs + 1000);
        }
        default: return fail(409, 'receiver_lease_lost', 'This receiver no longer owns the processing lease.');
      }
    }
  } catch (error) {
    const raced = await receipt.first<{ id: string; request_hash: string }>();
    if (raced) return replay(raced);
    throw error;
  }
  const message = (await store.get(messageId))!;
  await addImageAttachments(env, viewer, thread, [message]);
  await notify().catch(() => console.warn(JSON.stringify({ code: 'image_notification_deferred' })));
  return json({ message, replayed: false }, 201);
}

export async function imageRoutes(request: Request, env: Env, path: string, viewer: Identity, notify: (thread: string) => Promise<void>) {
  if (path === '/admin/images/cleanup' && request.method === 'POST') {
    owner(viewer.principal);
    return json(await cleanupImages(env));
  }
  const upload = /^\/threads\/([^/]+)\/images$/.exec(path);
  if (upload && request.method === 'POST') return uploadPhoto(request, env, viewer, upload[1], () => notify(upload[1]));
  const image = /^\/images\/([^/]+)$/.exec(path);
  if (image && request.method === 'GET') return getPhoto(request, env, viewer, image[1]);
  if (image && request.method === 'DELETE') return deletePhoto(request, env, viewer, image[1], notify);
  return null;
}
