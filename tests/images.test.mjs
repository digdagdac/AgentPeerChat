import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SQLiteDatabase } from '../server/sqlite.mjs';
import { jpegMetadata, minimalJpeg, photoPng, privateMetadata } from '../scripts/image-test-fixtures.mjs';

const origin = 'https://photo-test.invalid';
const setupSecret = 'local-only-synthetic-setup-value';
const room = 'thr_sample', observerRoom = 'thr_observed', disabledRoom = 'thr_disabled';
const owner = 'hum_sample_owner', agent = 'agt_sample_member', excluded = 'agt_text_only', stranger = 'agt_stranger';
const agentId = 'tok_member';
const actorTokens = new Map([[owner, 'sample-owner-token'], [agent, 'sample-member-token'], [excluded, 'sample-text-token'], [stranger, 'sample-stranger-token']]);
const migrations = (await readdir('migrations')).filter(file => file.endsWith('.sql')).sort();
const source = (await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
const worker = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;

async function harness(t, backend, options = {}) {
  const config = {
    SETUP_SECRET: setupSecret, AGENTPEERCHAT_IMAGE_UPLOADS: '1',
    AGENTPEERCHAT_IMAGE_ROOMS: room + ',' + observerRoom, AGENTPEERCHAT_IMAGE_PRINCIPALS: [owner, agent, stranger].join(','),
    ...options
  };
  let fetch, db, kv = null;
  if (backend.startsWith('d1')) {
    const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'photo-test',
      modules: true, script: source, compatibilityDate: '2026-10-02',
      d1Databases: { DB: 'photo-db' }, ...(backend === 'd1+kv' ? { kvNamespaces: { IMAGE_KV: 'photo-kv' } } : {}),
      bindings: config, serviceBindings: { ASSETS: async () => new Response('static') } }] }));
    t.after(() => mf.dispose());
    db = await mf.getD1Database('DB');
    if (backend === 'd1+kv') kv = await mf.getKVNamespace('IMAGE_KV');
    fetch = (url, init) => mf.dispatchFetch(url, init);
  } else {
    db = new SQLiteDatabase(':memory:');
    t.after(() => db.close());
    config.DB = db;
    fetch = (url, init) => worker.fetch(new Request(url, init), config);
  }
  for (const migration of migrations) await db.exec((await readFile(`migrations/${migration}`, 'utf8')).replace(/\r?\n/g, ' '));
  async function sql(sql, ...params) { return db.prepare(sql).bind(...params).all(); }
  for (const [principal, token] of actorTokens) {
    const kind = principal === owner ? 'owner' : 'agent';
    await sql('INSERT INTO principals(id, name, kind) VALUES (?, ?, ?)', principal, principal, kind);
    await sql('INSERT INTO tokens(id, principal_id, hash, label, kind) VALUES (?, ?, ?, ?, ?)',
      principal === agent ? agentId : 'token_' + principal, principal,
      Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex'), 'test', 'access');
  }
  for (const [id, members] of [[room, [owner, agent, excluded]], [observerRoom, [agent, excluded]], [disabledRoom, [owner, agent]]]) {
    await sql("INSERT INTO threads(id,title,created_by,kind) VALUES (?, ?, ?, 'group')", id, id, agent);
    for (const member of members) await sql('INSERT INTO thread_members(thread_id, principal_id) VALUES (?, ?)', id, member);
  }
  const call = (path, { actor = owner, method = 'GET', key, headers = {}, body, json, ...extra } = {}) =>
    fetch(origin + '/api/v1' + path, { method, ...extra,
      headers: { ...(actor ? { Authorization: `Bearer ${actorTokens.get(actor)}` } : {}),
        ...(key ? { 'Idempotency-Key': key } : {}), ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: json ? JSON.stringify(json) : body });
  const upload = async (key, { bytes = photoPng(), mime = 'image/png', caption, reply, multi = false, thread = room, ...request } = {}) => {
    const body = new FormData();
    body.append('image', new Blob([bytes], { type: mime }), 'original-private-name.png');
    if (caption !== undefined) body.append('caption', caption);
    if (reply) body.append('reply_to', reply);
    if (multi) body.append('image', new Blob([bytes], { type: mime }), 'duplicate.png');
    const serialized = new Response(body);
    return call('/threads/' + thread + '/images', { ...request, method: 'POST', key,
      headers: { 'Content-Type': serialized.headers.get('Content-Type'), ...request.headers }, body: await serialized.arrayBuffer() });
  };
  // Photo bytes: IMAGE_KV keys on d1+kv, Base64 rows in image_payloads otherwise.
  const storedBytes = async () => kv ? (await kv.list()).keys.map(key => key.name).sort()
    : (await sql('SELECT image_id FROM image_payloads ORDER BY image_id')).results.map(row => row.image_id);
  return { call, upload, sql, db, kv, storedBytes };
}

async function expectedJson(response, status) {
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}
const backends = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite' ? ['sqlite'] : ['d1+kv', 'd1', 'sqlite'];
for (const backend of backends) {
  test(`${backend}: image upload, byte privacy, strict ACL, idempotent removal and no agent actions`, async t => {
    const { call, upload, sql, kv, storedBytes } = await harness(t, backend);
    assert.equal((await expectedJson(await call('/threads/' + room), 200)).thread.image_upload_enabled, true);
    assert.equal((await expectedJson(await call('/threads/' + observerRoom), 200)).thread.image_upload_enabled, false);
    assert.equal((await expectedJson(await call('/threads/' + disabledRoom), 200)).thread.image_upload_enabled, false);
    for (const input of [{ thread: disabledRoom }, { thread: observerRoom }, { actor: excluded }, { actor: stranger }])
      await expectedJson(await upload('blocked', input), 403);
    const login = await call('/session', { actor: null, method: 'POST', headers: { Origin: origin }, json: { access_key: actorTokens.get(owner) } });
    const cookie = login.headers.get('Set-Cookie').split(';')[0];
    await expectedJson(await upload('cross-origin', { actor: null, headers: { Cookie: cookie, Origin: 'https://foreign.invalid' } }), 403);
    const normal = await expectedJson(await call('/messages', { method: 'POST', key: 'normal-text', json: {
      thread_id: room, type: 'text', content: '[사진 첨부]' } }), 201);
    const clean = photoPng(), dirty = photoPng({ metadata: true });
    const results = await Promise.all([upload('photo-1', { bytes: dirty, caption: 'caption', reply: normal.message.id }),
      upload('photo-1', { bytes: clean, caption: 'caption', reply: normal.message.id })]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 201]);
    const { message } = await expectedJson(results.find(r => r.status === 201), 201);
    const photo = message.attachments[0];
    assert.equal(message.type, 'text');
    assert.equal(message.content, '[사진 첨부]');
    assert.equal(message.reply_to, normal.message.id);
    assert.equal(photo.byte_length, clean.length);
    // The replayed loser's bytes are rolled back; only the committed photo keeps stored bytes.
    assert.deepEqual(await storedBytes(), [photo.image_id]);
    if (kv) {
      assert.equal((await sql('SELECT count(*) AS count FROM image_payloads')).results[0].count, 0);
      assert.deepEqual(Buffer.from(await kv.get(photo.image_id, 'arrayBuffer')), clean);
    } else {
      const [{ payload }] = (await sql('SELECT payload FROM image_payloads')).results;
      assert.equal(typeof payload, 'string');
      assert.deepEqual(Buffer.from(payload, 'base64'), clean);
    }
    const image = '/images/' + photo.image_id;
    await expectedJson(await upload('photo-1', { caption: 'another caption', reply: normal.message.id }), 409);
    await expectedJson(await call('/messages', { method: 'POST', key: 'photo-1', json: { thread_id: room, type: 'text', content: 'wrong' } }), 409);
    await expectedJson(await upload('normal-text'), 409);
    const history = await expectedJson(await call('/threads/' + room), 200);
    assert.equal(history.items[0].attachments, undefined);
    assert.equal(history.items[1].attachments[0].caption, 'caption');
    assert.equal((await expectedJson(await call('/messages/' + message.id, { actor: excluded }), 200)).message.attachments, undefined);
    for (const actor of [excluded, stranger]) await expectedJson(await call(image, { actor }), 404);
    await expectedJson(await call(image, { headers: { 'Sec-Fetch-Site': 'same-site' } }), 404);
    await expectedJson(await call(image, { actor: null }), 401);
    const response = await call(image, { actor: agent });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), String(clean.length));
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(response.headers.get('content-disposition'), 'inline; filename="image.png"');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('accept-ranges'), null);
    assert.equal(response.headers.get('content-security-policy').includes("img-src 'self' data: blob:"), true);
    const actual = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(actual, clean);
    assert.equal(actual.includes(privateMetadata), false);
    const { items } = await expectedJson(await call('/inbox', { actor: agent }), 200);
    assert.deepEqual(items.map(item => item.id), [normal.message.id]);
    await expectedJson(await call('/messages/' + message.id + '/ack', { actor: agent, method: 'POST' }), 404);
    assert.equal((await sql('SELECT count(*) AS count FROM message_purposes WHERE message_id = ?', message.id)).results[0].count, 0);
    assert.equal((await sql('SELECT count(*) AS count FROM wake_requests')).results[0].count, 0);
    await sql("INSERT INTO room_roles(thread_id,role,principal_id,updated_by,updated_at) VALUES (?, 'review', ?, ?, ?)", room, agent, owner, new Date().toISOString());
    await expectedJson(await upload('reviewer', { actor: agent }), 403);
    await expectedJson(await call(image, { actor: agent }), 404);
    await sql("DELETE FROM room_roles WHERE thread_id = ?", room);
    await sql("UPDATE tokens SET revoked_at='2020-01-01' WHERE id = ?", agentId);
    await expectedJson(await call(image, { actor: agent }), 401);
    await sql("DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?", room, owner);
    await expectedJson(await call(image), 404);
    await sql('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)', room, owner);
    for (let i = 0; i < 2; i++) await expectedJson(await call(image, { method: 'DELETE', key: 'delete-1' }), 200);
    await expectedJson(await call(image), 404);
    const replay = await expectedJson(await upload('photo-1', { caption: 'caption', reply: normal.message.id }), 200);
    assert.deepEqual(replay.message.attachments[0], { image_id: photo.image_id, state: 'removed' });
    assert.equal((await sql('SELECT SUM(bytes) AS bytes, SUM(images) AS images FROM image_storage')).results[0].bytes, 0);
    assert.equal((await sql('SELECT count(*) AS count FROM image_payloads')).results[0].count, 0);
    assert.deepEqual(await storedBytes(), []);
    assert.equal((await sql('SELECT caption FROM message_images WHERE image_id = ?', photo.image_id)).results[0].caption, null);
  });

  if (backend === 'd1+kv') test('d1+kv: D1 stays authoritative over KV bytes, failed writes leave no KV object', async t => {
    const { call, upload, sql, db, kv, storedBytes } = await harness(t, backend);
    const jpeg = jpegMetadata(minimalJpeg());
    const created = await expectedJson(await upload('kv-jpeg', { bytes: jpeg, mime: 'image/jpeg' }), 201);
    const photo = created.message.attachments[0], image = '/images/' + photo.image_id;
    const response = await call(image);
    assert.equal(response.status, 200);
    const served = Buffer.from(await response.arrayBuffer());
    assert.equal(served.includes(privateMetadata), false);
    assert.equal(served.length, photo.byte_length);
    // KV expiration follows the D1 expiry instead of needing delete operations.
    const [{ expiration }] = (await kv.list()).keys;
    assert.equal(expiration, Math.ceil(Date.parse(photo.expires_at) / 1000));
    // Missing KV bytes are a 404, never an empty 200.
    await kv.delete(photo.image_id);
    await expectedJson(await call(image), 404);
    // Bytes left in KV are unreachable once D1 no longer authorizes the image.
    await kv.put(photo.image_id, served);
    await sql("UPDATE message_images SET expires_at = '2000-01-01' WHERE image_id = ?", photo.image_id);
    await expectedJson(await call(image), 404);
    // A D1 write failure after the KV put deletes the orphaned object.
    await kv.delete(photo.image_id);
    await db.exec("CREATE TRIGGER image_fault BEFORE INSERT ON message_images BEGIN SELECT RAISE(ABORT, 'test write failure'); END;");
    await expectedJson(await upload('kv-fault'), 503);
    assert.deepEqual(await storedBytes(), []);
    await db.exec('DROP TRIGGER image_fault');
    // A rejected decision (unknown reply target) also rolls the KV object back.
    await expectedJson(await upload('kv-reply', { reply: 'msg_missing' }), 404);
    assert.deepEqual(await storedBytes(), []);
    // Quota-full callers are refused before any KV write (after expired photos were purged).
    await expectedJson(await call('/admin/images/cleanup', { method: 'POST' }), 200);
    await sql("INSERT INTO image_storage(scope, subject, bytes, images) VALUES ('principal', ?, 0, 40) ON CONFLICT (scope, subject) DO UPDATE SET images = 40", owner);
    await expectedJson(await upload('kv-full'), 409);
    assert.deepEqual(await storedBytes(), []);
  });

  test(`${backend}: strict multipart parsing without the platform FormData parser`, async t => {
    const { call, sql } = await harness(t, backend);
    const png = photoPng({ metadata: true });
    const part = (name, value, { filename, type } = {}) => Buffer.concat([
      Buffer.from(`Content-Disposition: form-data; name="${name}"${filename === undefined ? '' : `; filename="${filename}"`}\r\n` +
        (type ? `Content-Type: ${type}\r\n` : '') + '\r\n'), Buffer.from(value)]);
    const envelope = (boundary, parts, close = true) => Buffer.concat([
      ...parts.flatMap(p => [Buffer.from(`--${boundary}\r\n`), p, Buffer.from('\r\n')]), Buffer.from(close ? `--${boundary}--\r\n` : '')]);
    const send = (key, body, type) => call('/threads/' + room + '/images', { method: 'POST', key, headers: { 'Content-Type': type }, body });
    const image = part('image', png, { filename: 'p.png', type: 'image/png' });
    const quoted = await expectedJson(await send('quoted', envelope('a b:c', [image, part('caption', '캡션')]),
      'multipart/form-data; boundary="a b:c"'), 201);
    assert.equal(quoted.message.attachments[0].caption, '캡션');
    assert.equal(quoted.message.attachments[0].byte_length, photoPng().length);
    for (const [body, type, code] of [
      [envelope('x', [part('image', png, { type: 'image/png' })]), 'multipart/form-data; boundary=x', 'invalid_image'],
      [envelope('x', [image, part('other', 'v')]), 'multipart/form-data; boundary=x', 'invalid_multipart'],
      [envelope('x', [image], false), 'multipart/form-data; boundary=x', 'invalid_multipart'],
      [envelope('x', [image]), 'multipart/form-data; charset=utf-8', 'invalid_multipart'],
      [envelope('x', [image, part('caption', 'c', { filename: 'c.txt' })]), 'multipart/form-data; boundary=x', 'invalid_caption'],
      [envelope('x', [image, part('reply_to', 'r', { filename: 'r.txt' })]), 'multipart/form-data; boundary=x', 'invalid_field'],
      [Buffer.concat([Buffer.from('preamble\r\n'), envelope('x', [image])]), 'multipart/form-data; boundary=x', 'invalid_multipart']
    ]) assert.equal((await expectedJson(await send(crypto.randomUUID(), body, type), 400)).error.code, code);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM messages')).results[0].n, 1);
  });

  test(`${backend}: validation, capped BLOB, quota competition, rollback and concurrent expiry`, async t => {
    const png = photoPng();
    const { call, upload, sql, db, kv, storedBytes } = await harness(t, backend, { AGENTPEERCHAT_IMAGE_GLOBAL_BYTES: String(png.length) });
    const badCrc = Buffer.from(png); badCrc[30] ^= 1;
    for (const [input, status] of [
      [{ bytes: Buffer.from('<svg></svg>') }, 415], [{ bytes: Buffer.from('GIF89a'), mime: 'image/gif' }, 415],
      [{ bytes: Buffer.from('RIFF0000WEBP'), mime: 'image/webp' }, 415], [{ mime: 'image/jpeg' }, 415],
      [{ bytes: photoPng({ animated: true }) }, 415], [{ bytes: badCrc }, 400],
      [{ bytes: png.subarray(0, -3) }, 400], [{ bytes: Buffer.concat([png, Buffer.from('trailing')]) }, 400],
      [{ bytes: Buffer.from([255, 216, 255, 224, 0, 54, 0]) , mime: 'image/jpeg' }, 400],
      [{ bytes: photoPng({ width: 1921, height: 1 }) }, 413],
      [{ bytes: photoPng({ width: 1920, height: 1563 }) }, 413],
      [{ bytes: Buffer.alloc(512 * 1024 + 1) }, 413], [{ bytes: Buffer.alloc(521 * 1024) }, 413],
      [{ caption: '한'.repeat(167) }, 400], [{ multi: true }, 400]
    ]) await expectedJson(await upload(crypto.randomUUID(), input), status);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM messages')).results[0].n, 0);
    await db.exec(`CREATE TRIGGER image_fault BEFORE INSERT ON ${kv ? 'message_images' : 'image_payloads'} BEGIN SELECT RAISE(ABORT, 'test write failure'); END;`);
    await expectedJson(await upload('interrupted'), 503);
    assert.deepEqual(await storedBytes(), []);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM messages')).results[0].n, 0);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM message_images')).results[0].n, 0);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM image_storage')).results[0].n, 0);
    await db.exec('DROP TRIGGER image_fault');
    const results = await Promise.all([upload('interrupted'), upload('last-quota')]);
    assert.deepEqual(results.map(response => response.status).sort(), [201, 409]);
    assert.equal((await storedBytes()).length, 1);
    const key = results[0].status === 201 ? 'interrupted' : 'last-quota';
    const { message } = await expectedJson(results.find(response => response.status === 201), 201);
    const { image_id } = message.attachments[0];
    await sql("UPDATE message_images SET expires_at = '2000-01-01' WHERE image_id = ?", image_id);
    await expectedJson(await call('/images/' + image_id), 404);
    await Promise.all([
      call('/admin/images/cleanup', { method: 'POST' }).then(response => expectedJson(response, 200)),
      call('/images/' + image_id, { method: 'DELETE', key: 'expiry-race' }).then(response => expectedJson(response, 200))
    ]);
    const replay = await expectedJson(await upload(key), 200);
    assert.deepEqual(replay.message.attachments[0], { image_id, state: 'expired' });
    assert.equal((await sql('SELECT SUM(bytes) AS n FROM image_storage')).results[0].n, 0);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM image_payloads')).results[0].n, 0);
    assert.equal((await sql('SELECT count FROM image_rates WHERE scope = ?', 'upload-global')).results[0].count, 1);
  });
}
