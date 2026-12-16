import { notifyBrowserIds } from './realtime';
import { checkReplyLimit, limitedResponse, recordLimited, replyLimitChecks, type ReplyLimit } from './reply-limits';
import { fail, hash, id, owner, str, validToken, type Identity } from './security';
import { D1MessageStore, decodeMessage, type MessageRow } from './store';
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

// Base64 TEXT keeps the no-KV fallback (Node SQLite, D1 without IMAGE_KV) off D1's slow
// JSON int-array BLOB path. Native toBase64/fromBase64 when present, plain fallback otherwise.
type Base64Bytes = Uint8Array & { toBase64?: () => string };
const nativeFromBase64 = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }).fromBase64;
function toBase64(bytes: Uint8Array) {
  const native = (bytes as Base64Bytes).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  if (typeof nativeFromBase64 === 'function') return nativeFromBase64(text);
  const binary = atob(text), bytes = new Uint8Array(binary.length);
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
  return bytes;
}

const invalidMultipart = (): never => fail(400, 'invalid_multipart', 'The multipart photo could not be read.');
// Reads the envelope with one native copy when Content-Length is declared; chunked bodies
// keep the incremental capped reader so an untrusted stream cannot exceed the envelope.
async function readEnvelope(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get('Content-Length');
  if (Number(declared) > MAX_IMAGE_ENVELOPE) imageTooLarge();
  if (declared !== null && /^\d+$/.test(declared.trim())) {
    if (!request.body) return fail(400, 'invalid_multipart', 'A multipart photo is required.');
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > MAX_IMAGE_ENVELOPE) imageTooLarge();
    return bytes;
  }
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
  return bytes.subarray(0, size);
}

function findBytes(haystack: Uint8Array, needle: Uint8Array, from: number) {
  for (let at = haystack.indexOf(needle[0], from); at >= 0 && at + needle.length <= haystack.length; at = haystack.indexOf(needle[0], at + 1)) {
    let index = 1;
    while (index < needle.length && haystack[at + index] === needle[index]) index++;
    if (index === needle.length) return at;
  }
  return -1;
}
interface FormPart { name: string; file: boolean; type: string; start: number; end: number }
const headerBreak = textEncoder.encode('\r\n\r\n');
// Strict RFC 7578 multipart/form-data over the received bytes, without copying the photo.
// Only what this endpoint needs: form-data parts with a quoted or token name, optional filename.
function multipartParts(body: Uint8Array, contentType: string) {
  const boundary = /;\s*boundary=(?:"([^"\r\n]{1,70})"|([^\s;"]{1,70}))\s*(?:;|$)/i.exec(contentType);
  const marker = boundary?.[1] ?? boundary?.[2];
  if (!marker) return invalidMultipart();
  const opening = textEncoder.encode('--' + marker), delimiter = textEncoder.encode('\r\n--' + marker);
  if (findBytes(body.subarray(0, opening.length), opening, 0) !== 0) invalidMultipart();
  const parts: FormPart[] = [], decoder = new TextDecoder();
  for (let at = opening.length; ;) {
    if (body[at] === 45 && body[at + 1] === 45) return parts;
    while (body[at] === 32 || body[at] === 9) at++;
    if (body[at] !== 13 || body[at + 1] !== 10 || parts.length >= 8) invalidMultipart();
    const headerEnd = findBytes(body, headerBreak, at);
    if (headerEnd < 0 || headerEnd - at > 4096) invalidMultipart();
    let name: string | null = null, file = false, type = '';
    for (const line of decoder.decode(body.subarray(at + 2, Math.max(at + 2, headerEnd))).split('\r\n')) {
      if (!line) continue;
      const colon = line.indexOf(':');
      if (colon < 1) invalidMultipart();
      const header = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1).trim();
      if (header === 'content-type') type = value.toLowerCase();
      if (header !== 'content-disposition') continue;
      if (!/^form-data\s*(;|$)/i.test(value)) invalidMultipart();
      for (const param of value.matchAll(/;\s*([A-Za-z*]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/g)) {
        const key = param[1].toLowerCase();
        if (key === 'name') name = (param[2] ?? param[3]).replace(/\\(.)/g, '$1');
        if (key === 'filename' || key === 'filename*') file = true;
      }
    }
    if (name === null) invalidMultipart();
    const end = findBytes(body, delimiter, headerEnd + 4);
    if (end < 0) invalidMultipart();
    parts.push({ name: name!, file, type, start: headerEnd + 4, end });
    at = end + delimiter.length;
  }
}

async function imageForm(request: Request) {
  const type = request.headers.get('Content-Type') ?? '';
  if (!/^multipart\/form-data\s*;/i.test(type)) fail(415, 'content_type', 'Use multipart/form-data.');
  const body = await readEnvelope(request);
  const parts = multipartParts(body, type);
  const form = new Map<string, FormPart>();
  for (const part of parts) {
    if (!['image', 'caption', 'reply_to'].includes(part.name) || form.has(part.name))
      fail(400, 'invalid_multipart', 'Send one photo and optional caption and reply fields.');
    form.set(part.name, part);
  }
  const photo = form.get('image');
  if (!photo?.file) return fail(400, 'invalid_image', 'Send one photo.');
  if (photo.end - photo.start > MAX_IMAGE_BYTES) imageTooLarge();
  const text = (part: FormPart) => new TextDecoder().decode(body.subarray(part.start, part.end));
  const captionPart = form.get('caption');
  const caption = captionPart && !captionPart.file ? text(captionPart) : null;
  if (captionPart && (captionPart.file || textEncoder.encode(caption!).length > MAX_CAPTION_BYTES))
    return fail(400, 'invalid_caption', 'Photo captions can be up to 500 bytes.');
  const reply = form.get('reply_to');
  const replyTo = reply === undefined ? null : str(reply.file ? null : text(reply), 'reply_to', 80);
  return { image: sanitizeImage(body.subarray(photo.start, photo.end), photo.type), caption: caption || null, replyTo };
}

const storedImage = `FROM message_images i JOIN messages m
  ON m.id = i.message_id AND m.thread_id = i.thread_id AND m.sender_id = i.sender_id`;

// One D1 batch after authentication: existence/ACL, read rate check, metadata, then the
// rate increment. Bytes come from IMAGE_KV only after D1 has authorized this viewer.
async function getPhoto(request: Request, env: Env, viewer: Identity, imageId: string) {
  const origin = request.headers.get('Origin'), site = request.headers.get('Sec-Fetch-Site');
  if ((origin && origin !== new URL(request.url).origin) || site === 'cross-site' || site === 'same-site') return notFound();
  if (!principalAllowed(env, viewer)) return notFound();
  const nowMs = Date.now(), now = new Date(nowMs).toISOString(), kv = env.IMAGE_KV;
  const active = `WHERE i.image_id = ? AND i.removed_at IS NULL AND i.purged_at IS NULL AND i.expires_at > ?
    AND i.thread_id IN (SELECT value FROM json_each(?)) AND ${memberAccess('i.thread_id')}`;
  const args = [imageId, now, JSON.stringify(allowList(env.AGENTPEERCHAT_IMAGE_ROOMS)), ...viewerArgs(viewer, now)];
  const rates = [rate('read-minute', viewer.principal.id, nowMs, minute, 30), rate('read-day', '', nowMs, day, 5000)];
  const cte = rateRows(rates);
  const [gate, found] = await env.DB.batch<{ found: number; retry: number | null } & Pick<ImageRow, 'mime' | 'byte_length'> & { payload?: string }>([
    env.DB.prepare(`${cte} SELECT EXISTS (SELECT 1 ${storedImage} ${active}) AS found, (SELECT MAX(r.resets_at) ${rateHits}) AS retry`)
      .bind(...rates.flat(), ...args),
    env.DB.prepare(`${cte} SELECT i.mime, i.byte_length${kv ? '' : ', b.payload'} ${storedImage}
      ${kv ? '' : 'JOIN image_payloads b ON b.image_id = i.image_id'} ${active} AND NOT EXISTS (SELECT 1 ${rateHits})`)
      .bind(...rates.flat(), ...args),
    env.DB.prepare(`${cte} ${rateWrite} WHERE EXISTS (SELECT 1 ${storedImage} ${active}) AND NOT EXISTS (SELECT 1 ${rateHits}) ${increment}`)
      .bind(...rates.flat(), ...args)
  ]);
  if (!gate.results[0]?.found) return notFound();
  if (gate.results[0].retry) return retryResponse(gate.results[0].retry);
  const row = found.results[0];
  if (!row) return notFound();
  let bytes: Uint8Array<ArrayBuffer>;
  if (kv) {
    const stored = await kv.get(imageId, 'arrayBuffer');
    if (!stored) return notFound();
    bytes = new Uint8Array(stored);
  } else bytes = fromBase64(row.payload ?? '');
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
      WHERE image_id IN (SELECT image_id FROM (${picked})) RETURNING image_id`).bind(...(removed ? [now, now] : [now]), ...args)
  ];
}
// D1 is committed first, so the photo already reads as 404 everywhere; the KV delete only frees bytes.
async function dropStoredBytes(env: Env, ids: string[]) {
  if (env.IMAGE_KV) await Promise.all(ids.map(imageId => env.IMAGE_KV!.delete(imageId)
    .catch(() => console.warn(JSON.stringify({ code: 'image_bytes_delete_deferred' })))));
}

// Expired KV bytes need no delete: each put carries an absolute expiration at the D1 expires_at.
export async function cleanupImages(env: Env, nowMs = Date.now()) {
  const results = await env.DB.batch([
    ...purgeStatements(env, 'expires_at <= ?', [new Date(nowMs).toISOString()], new Date(nowMs).toISOString(), false),
    env.DB.prepare(`DELETE FROM image_rates WHERE (scope, subject, resets_at) IN
      (SELECT scope, subject, resets_at FROM image_rates WHERE resets_at <= ? ORDER BY resets_at LIMIT 256)`).bind(nowMs)
  ]);
  return { purged: results[2].results.length };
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
  if (removed.results.length) await dropStoredBytes(env, removed.results.map(row => row.image_id));
  if (!access.results.length) return notFound();
  if (previous.results[0]?.image_id && previous.results[0].image_id !== imageId) return conflict();
  if (removed.results.length) await notify(access.results[0].thread_id).catch(() => {});
  return json({ ok: true });
}

const storageFull = (): never => fail(409, 'image_storage_full', 'Photo storage limit reached. Delete older photos or wait for 14-day expiration.');
const browserRecipients = `SELECT id FROM principals WHERE active = 1 AND (kind = 'owner' OR (kind = 'human'
  AND id IN (SELECT principal_id FROM thread_members WHERE thread_id = ?)))`;

// Workers Free CPU budget (10 ms): one pre-gate D1 batch before reading the body, one write
// batch after it, photo bytes in IMAGE_KV (binary, no D1 JSON serialization). Without
// IMAGE_KV the bytes stay inside the same atomic D1/SQLite batch as Base64 TEXT.
async function uploadPhoto(request: Request, env: Env, viewer: Identity, thread: string) {
  const principal = viewer.principal, kv = env.IMAGE_KV;
  // The allowlists survive closing uploads, so known receipts and existing images can still be read.
  if (!roomAllowed(env, thread) || !principalAllowed(env, viewer)) return uploadDenied();
  const key = str(request.headers.get('Idempotency-Key'), 'Idempotency-Key', 128), start = Date.now();
  const startIso = new Date(start).toISOString(), open = uploadsOpen(env);
  const fence = principal.kind === 'agent' ? request.headers.get('X-AgentPeerChat-Receiver') : null;
  const receiptSql = 'SELECT id, request_hash FROM messages WHERE sender_id = ? AND idempotency_key = ?';
  const lease = 'EXISTS (SELECT 1 FROM receiver_leases WHERE principal_id = ? AND fence = ? AND expires_at > ?)';
  const leaseArgs = fence ? [principal.id, fence, start] : [];
  const attempts = [rate('attempt-hour', principal.id, start, hour, 32), rate('attempt-day', '', start, day, 800)];
  const quotas = [rate('upload-hour', principal.id, start, hour, 8),
    rate('upload-day', principal.id, start, day, 20), rate('upload-global', '', start, day, 200)];
  // An attempt is counted only for a member that may send here and still holds its receiver lease.
  const attemptGuard = `${memberAccess('?')} AND ${open ? '1' : `EXISTS (${receiptSql})`} AND ${fence ? lease : '1'}`;
  const attemptArgs = [thread, ...viewerArgs(viewer, startIso), ...(open ? [] : [principal.id, key]), ...leaseArgs];
  type Gate = { allowed: number; receipt_id: string | null; receipt_hash: string | null; lease: number;
    retry: number | null; upload_retry: number | null; p_images: number | null; p_bytes: number | null; t_bytes: number | null; g_bytes: number | null };
  const [gateResult, , limitResult] = await env.DB.batch<Gate & ReplyLimit>([
    env.DB.prepare(`${rateRows(attempts)}, quota(scope, subject, resets_at, max_count) AS (VALUES ${quotas.map(() => '(?, ?, ?, ?)').join(',')})
      SELECT ${memberAccess('?')} AS allowed,
      (SELECT id FROM messages WHERE sender_id = ? AND idempotency_key = ?) AS receipt_id,
      (SELECT request_hash FROM messages WHERE sender_id = ? AND idempotency_key = ?) AS receipt_hash,
      ${fence ? lease : '1'} AS lease,
      (SELECT MAX(r.resets_at) ${rateHits}) AS retry,
      (SELECT MAX(q.resets_at) FROM quota q JOIN image_rates saved USING (scope, subject, resets_at) WHERE saved.count >= q.max_count) AS upload_retry,
      (SELECT images FROM image_storage WHERE scope = 'principal' AND subject = ?) AS p_images,
      (SELECT bytes FROM image_storage WHERE scope = 'principal' AND subject = ?) AS p_bytes,
      (SELECT bytes FROM image_storage WHERE scope = 'thread' AND subject = ?) AS t_bytes,
      (SELECT bytes FROM image_storage WHERE scope = 'global' AND subject = '') AS g_bytes`)
      .bind(...attempts.flat(), ...quotas.flat(), thread, ...viewerArgs(viewer, startIso), principal.id, key, principal.id, key,
        ...leaseArgs, principal.id, principal.id, thread),
    env.DB.prepare(`${rateRows(attempts)} ${rateWrite} WHERE NOT EXISTS (SELECT 1 ${rateHits}) AND ${attemptGuard} ${increment}`)
      .bind(...attempts.flat(), ...attemptArgs),
    ...(principal.kind === 'agent' ? [env.DB.prepare('SELECT * FROM room_reply_limits WHERE thread_id = ?').bind(thread)] : [])
  ]);
  const gate = gateResult.results[0];
  if (!gate?.allowed || (!open && !gate.receipt_id)) return uploadDenied();
  if (fence && !gate.lease) fail(409, 'receiver_lease_lost', 'This receiver no longer owns the processing lease.');
  if (gate.retry) return retryResponse(gate.retry);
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
  const receipt = env.DB.prepare(receiptSql).bind(principal.id, key);
  if (gate.receipt_id) return replay({ id: gate.receipt_id, request_hash: gate.receipt_hash ?? '' });
  if (!open) return uploadDenied();

  const size = image.bytes.length, cap = globalCap(env);
  // Read-only pre-checks so a rejected upload never spends a KV write; the write batch re-decides.
  if (kv && gate.upload_retry) return retryResponse(gate.upload_retry);
  const full = (gate.p_images ?? 0) >= 40 || (gate.p_bytes ?? 0) + size > 16 * MiB ||
    (gate.t_bytes ?? 0) + size > 32 * MiB || (gate.g_bytes ?? 0) + size > cap;
  // The Node server has no cron, so it keeps purging expired photos on upload; Workers rely
  // on the */15 cron and purge here only when a cap is actually reached.
  let purged = 0;
  if (!kv || full) {
    try { purged = (await cleanupImages(env)).purged; } catch { console.warn(JSON.stringify({ code: 'image_expiry_deferred' })); }
  }
  if (kv && full && !purged) return storageFull();
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const imageId = id('img'), messageId = id('msg');
  const rates = [rate('upload-hour', principal.id, nowMs, hour, 8),
    rate('upload-day', principal.id, nowMs, day, 20), rate('upload-global', '', nowMs, day, 200)];
  const limit = principal.kind === 'agent' ? (limitResult?.results[0] as ReplyLimit | undefined) ?? null : null;
  const checks = limit ? replyLimitChecks(limit, nowMs) : [];
  const replyGate = checks.length ? `WHEN NOT (${checks.map(check => check.sql).join(' AND ')}) THEN -4` : '';
  const bindings = [thread, ...viewerArgs(viewer, now), thread, principal.id, replyTo, replyTo, thread,
    ...checks.flatMap(check => check.args), ...rates.flat(), principal.id, size, thread, size, size, cap];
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
  const expiresMs = nowMs + 14 * day, expiry = new Date(expiresMs).toISOString();
  if (kv) {
    // Absolute expiration matches D1 expires_at, so expiry needs no KV delete operations.
    try { await kv.put(imageId, image.bytes, { expiration: Math.ceil(expiresMs / 1000) }); }
    catch {
      console.warn(JSON.stringify({ code: 'image_bytes_write_failed' }));
      return fail(503, 'image_storage_unavailable', 'Photo storage is temporarily unavailable. Try again later.');
    }
  }
  const batch = [
    env.DB.prepare(decision).bind(...bindings),
    env.DB.prepare('INSERT INTO messages(id, thread_id, sender_id, type, content, idempotency_key, request_hash, reply_to, created_at) ' +
      `SELECT ?, ?, ?, 'text', ?, ?, ?, ?, ? WHERE (${decision}) = 1
      ${fence ? `AND ${lease}` : ''} RETURNING *`)
      .bind(messageId, thread, principal.id, JSON.stringify('[사진 첨부]'), key, fingerprint, replyTo, now, ...bindings,
        ...(fence ? [principal.id, fence, nowMs] : [])),
    env.DB.prepare(`INSERT INTO message_images(image_id, message_id, thread_id, sender_id, mime, width, height, byte_length, sha256, caption, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${saved}`)
      .bind(imageId, messageId, thread, principal.id, image.mime, image.width, image.height, size, digest, caption, expiry, messageId),
    env.DB.prepare(`WITH targets AS (SELECT sender_id, thread_id, byte_length FROM message_images WHERE image_id = ?), charges AS (${scopes})
      ${charge} SELECT scope, subject, byte_length, 1 FROM charges WHERE true
      ON CONFLICT (scope, subject) DO UPDATE SET bytes = bytes + excluded.bytes, images = images + 1`).bind(imageId),
    env.DB.prepare(`${rateRows(rates)} ${rateWrite} WHERE ${saved} ${increment}`).bind(...rates.flat(), messageId),
    env.DB.prepare(`UPDATE threads SET message_count = message_count + 1, last_message_seq = (SELECT seq FROM messages WHERE id = ?)
      WHERE id = ? AND ${saved}`).bind(messageId, thread, messageId),
    ...(kv ? [] : [env.DB.prepare(`INSERT INTO image_payloads(image_id, payload) SELECT ?, ? WHERE ${saved}`)
      .bind(imageId, toBase64(image.bytes), messageId)]),
    // Last: the browser recipients, so notifying needs no further D1 round trip.
    ...(env.NOTIFICATIONS ? [env.DB.prepare(`${browserRecipients} AND ${saved}`).bind(thread, messageId)] : [])
  ];
  // A KV object without its committed D1 row is unreachable (D1 authorizes every read) and
  // self-expires; it is still deleted right away so rejected uploads leave no bytes behind.
  const rollback = () => kv ? dropStoredBytes(env, [imageId]) : Promise.resolve();
  let results: D1Result<Record<string, unknown>>[];
  try { results = await env.DB.batch<Record<string, unknown>>(batch); }
  catch (error) {
    const raced = await receipt.first<{ id: string; request_hash: string }>().catch(() => null);
    if (raced?.id !== messageId) await rollback();
    if (raced) return replay(raced);
    throw error;
  }
  const [gateRow, inserted] = results;
  const row = inserted.results[0] as MessageRow | undefined;
  if (!row) {
    await rollback();
    const raced = await receipt.first<{ id: string; request_hash: string }>();
    if (raced) return replay(raced);
    switch ((gateRow.results[0] as { permission?: number } | undefined)?.permission) {
      case -1: return uploadDenied();
      case -2: return fail(404, 'not_found', 'Message not found.');
      case -4: {
        const hit = limit && await checkReplyLimit(env, limit, nowMs);
        if (hit) { await recordLimited(env, thread, principal.id, hit, now); return limitedResponse(hit); }
        return json({ error: { code: 'auto_reply_limited', message: 'This room limits agent messages.' } }, 429, { 'Retry-After': '1' });
      }
      case -3: return storageFull();
      case 0: {
        const hit = await env.DB.prepare(`${rateRows(rates)} SELECT MAX(r.resets_at) AS retry ${rateHits}`)
          .bind(...rates.flat()).first<{ retry: number | null }>();
        return retryResponse(hit?.retry ?? nowMs + 1000);
      }
      default: return fail(409, 'receiver_lease_lost', 'This receiver no longer owns the processing lease.');
    }
  }
  const message = decodeMessage(row);
  message.attachments = [attachment({ image_id: imageId, message_id: messageId, sender_id: principal.id, thread_id: thread,
    mime: image.mime, byte_length: size, width: image.width, height: image.height, caption, expires_at: expiry, removed_at: null }, now)];
  if (env.NOTIFICATIONS) await notifyBrowserIds(env, results.at(-1)!.results.map(person => String(person.id)))
    .catch(() => console.warn(JSON.stringify({ code: 'image_notification_deferred' })));
  return json({ message, replayed: false }, 201);
}

export async function imageRoutes(request: Request, env: Env, path: string, viewer: Identity, notify: (thread: string) => Promise<void>) {
  if (path === '/admin/images/cleanup' && request.method === 'POST') {
    owner(viewer.principal);
    return json(await cleanupImages(env));
  }
  const upload = /^\/threads\/([^/]+)\/images$/.exec(path);
  if (upload && request.method === 'POST') return uploadPhoto(request, env, viewer, upload[1]);
  const image = /^\/images\/([^/]+)$/.exec(path);
  if (image && request.method === 'GET') return getPhoto(request, env, viewer, image[1]);
  if (image && request.method === 'DELETE') return deletePhoto(request, env, viewer, image[1], notify);
  return null;
}
