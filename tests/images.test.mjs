import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SQLiteDatabase } from '../server/sqlite.mjs';
import { droppedPngChunks, exifChunk, iccpChunk, pngChunk, quadrantPng, jpegMetadata, jpegOfSize, minimalJpeg, photoPng, photoPngOfSize, privateMetadata } from '../scripts/image-test-fixtures.mjs';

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
  let fetch, db;
  if (backend === 'd1') {
    const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'photo-test',
      modules: true, script: source, compatibilityDate: '2026-10-02',
      d1Databases: { DB: 'photo-db' },
      bindings: config, serviceBindings: { ASSETS: async () => new Response('static') } }] }));
    t.after(() => mf.dispose());
    db = await mf.getD1Database('DB');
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
  const storedBytes = async () => (await sql('SELECT image_id FROM image_payloads ORDER BY image_id')).results.map(row => row.image_id);
  return { call, upload, sql, db, config, storedBytes };
}

async function expectedJson(response, status) {
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}
const backends = process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite' ? ['sqlite'] : ['d1', 'sqlite'];
for (const backend of backends) {
  test(`${backend}: image upload, byte privacy, strict ACL, idempotent removal and no agent actions`, async t => {
    const { call, upload, sql, storedBytes } = await harness(t, backend);
    assert.equal((await expectedJson(await call('/threads/' + room), 200)).thread.image_upload_enabled, true);
    // Realtime hints refresh one list entry; it keeps the same upload flag as the list.
    for (const [id, enabled] of [[room, true], [disabledRoom, false]]) {
      assert.equal((await expectedJson(await call('/threads/' + id + '/summary'), 200)).thread.image_upload_enabled, enabled);
      assert.equal((await expectedJson(await call('/threads'), 200)).items.find(item => item.id === id).image_upload_enabled, enabled);
    }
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
    const [{ payload }] = (await sql('SELECT payload FROM image_payloads')).results;
    assert.equal(typeof payload, 'string');
    assert.deepEqual(Buffer.from(payload, 'base64'), clean);
    // The photo insert is counted by the sender counter exactly once, replays included.
    const sender = (await expectedJson(await call('/threads/' + room + '/summary'), 200)).thread;
    assert.equal(sender.message_count, 2);
    assert.equal(sender.participants.find(person => person.id === owner).sent_count, 2);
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

  test(`${backend}: metadata and bytes are written, deleted and expired in one transaction`, async t => {
    const { call, upload, sql, db, config, storedBytes } = await harness(t, backend);
    const jpeg = jpegMetadata(minimalJpeg());
    const send = async key => (await expectedJson(await upload(key, { bytes: jpeg, mime: 'image/jpeg' }), 201)).message.attachments[0];
    const photo = await send('jpeg'), image = '/images/' + photo.image_id;
    const response = await call(image);
    assert.equal(response.status, 200);
    const served = Buffer.from(await response.arrayBuffer());
    assert.equal(served.includes(privateMetadata), false);
    assert.equal(served.length, photo.byte_length);
    // A rejected decision (unknown reply target) stores neither metadata nor bytes.
    await expectedJson(await upload('unknown-reply', { reply: 'msg_missing' }), 404);
    assert.deepEqual(await storedBytes(), [photo.image_id]);
    // If the bytes cannot be deleted, the photo is not reported or recorded as removed.
    await db.exec("CREATE TRIGGER purge_fault BEFORE DELETE ON image_payloads BEGIN SELECT RAISE(ABORT, 'test delete failure'); END;");
    await expectedJson(await call(image, { method: 'DELETE', key: 'delete' }), 503);
    const state = async () => (await sql('SELECT removed_at, purged_at FROM message_images WHERE image_id = ?', photo.image_id)).results[0];
    assert.deepEqual({ ...await state() }, { removed_at: null, purged_at: null });
    assert.equal((await call(image)).status, 200);
    assert.equal((await sql("SELECT bytes FROM image_storage WHERE scope = 'global'")).results[0].bytes, photo.byte_length);
    await db.exec('DROP TRIGGER purge_fault');
    await expectedJson(await call(image, { method: 'DELETE', key: 'delete' }), 200);
    await expectedJson(await call(image), 404);
    assert.deepEqual(await storedBytes(), []);
    assert.ok((await state()).removed_at);
    // The cron pass frees expired bytes and leaves active photos alone, uploads open or not.
    const expired = await send('expired'), kept = await send('kept');
    await sql("UPDATE message_images SET expires_at = '2000-01-01' WHERE image_id = ?", expired.image_id);
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' },
      { ...config, DB: db, AGENTPEERCHAT_IMAGE_UPLOADS: undefined }, { waitUntil() {} });
    assert.deepEqual(await storedBytes(), [kept.image_id]);
    assert.equal((await sql("SELECT bytes FROM image_storage WHERE scope = 'global'")).results[0].bytes, kept.byte_length);
  });

  test(`${backend}: the cron runs photo expiry alongside the existing scheduled work`, async t => {
    const { call, upload, sql, db, config, storedBytes } = await harness(t, backend);
    const statements = [];
    const recorded = { prepare(text) { statements.push(text); return db.prepare(text); }, batch: list => db.batch(list) };
    const tick = async () => {
      statements.length = 0;
      await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, { ...config, DB: recorded }, { waitUntil() {} });
      // Running out of CPU cannot be caught, so every existing step must be finished before photo expiry starts.
      const photo = statements.map(text => /\b(?:message_images|image_(?:storage|payloads|rates))\b/.test(text)), first = photo.indexOf(true);
      assert.ok(first > 0);
      assert.equal(photo.slice(first).every(Boolean), true, 'photo expiry is the last scheduled step');
      for (const step of ['goal_schedules', 'agent_availability', 'wake_requests'])
        assert.ok(statements.slice(0, first).some(text => text.includes(step)), step + ' runs before photo expiry');
    };
    const arrange = async (key, due) => {
      const photo = (await expectedJson(await upload(key), 201)).message.attachments[0];
      await sql("UPDATE message_images SET expires_at = '2000-01-01' WHERE image_id = ?", photo.image_id);
      await sql(`INSERT INTO agent_availability(principal_id,state,until,set_by,updated_at) VALUES (?, 'limited', '2000-01-01', ?, '2000-01-01')
        ON CONFLICT(principal_id) DO UPDATE SET state = 'limited', until = '2000-01-01'`, agent, owner);
      await sql('UPDATE goal_schedules SET next_run_at = ?', due);
    };
    const availability = async () => (await sql('SELECT state FROM agent_availability WHERE principal_id = ?', agent)).results[0].state;
    const goals = async () => (await sql('SELECT count(*) AS n FROM goals')).results[0].n;
    await expectedJson(await call('/task-settings', { method: 'PUT', key: 'pm', json: { pm_id: agent } }), 200);
    await expectedJson(await call('/goal-schedules', { method: 'POST', key: 'schedule', json: { text: 'Recurring goal', every_hours: 1 } }), 201);
    await arrange('both', '2000-01-01T00:00:00.000Z');
    await tick();
    assert.deepEqual(await storedBytes(), []);
    assert.equal(await availability(), 'available');
    assert.equal(await goals(), 1);
    // A failing photo pass is logged and must not stop the existing work.
    await arrange('isolated', '2000-01-02T00:00:00.000Z');
    await db.exec("CREATE TRIGGER expiry_fault BEFORE DELETE ON image_payloads BEGIN SELECT RAISE(ABORT, 'test expiry failure'); END;");
    await tick();
    assert.equal((await storedBytes()).length, 1);
    assert.equal(await availability(), 'available');
    assert.equal(await goals(), 2);
    await db.exec('DROP TRIGGER expiry_fault');
    await tick();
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

  test(`${backend}: exactly 200 KiB is stored and one byte more is refused`, async t => {
    const { call, upload, sql, storedBytes } = await harness(t, backend), limit = 200 * 1024;
    for (const [make, mime] of [[photoPngOfSize, 'image/png'], [jpegOfSize, 'image/jpeg']]) {
      const { message } = await expectedJson(await upload('at-' + mime, { bytes: make(limit), mime }), 201);
      const [photo] = message.attachments;
      assert.equal(photo.byte_length, limit);
      assert.deepEqual(Buffer.from(await (await call('/images/' + photo.image_id)).arrayBuffer()), make(limit));
      const before = await storedBytes();
      const { error } = await expectedJson(await upload('over-' + mime, { bytes: make(limit + 1), mime }), 413);
      assert.equal(error.code, 'image_too_large');
      assert.deepEqual(await storedBytes(), before);
    }
    assert.equal((await sql('SELECT COUNT(*) AS n FROM messages')).results[0].n, 2);
  });

  test(`${backend}: stored and served PNG bytes keep no metadata, and data after the end is refused`, async t => {
    const { call, upload, sql } = await harness(t, backend), clean = quadrantPng();
    const chunks = droppedPngChunks.map(([type, content]) => pngChunk(type, content));
    const { message } = await expectedJson(await upload('metadata', { bytes: quadrantPng({ before: [...chunks, exifChunk(), iccpChunk()], after: chunks }) }), 201);
    const [{ payload }] = (await sql('SELECT payload FROM image_payloads')).results;
    const served = Buffer.from(await (await call('/images/' + message.attachments[0].image_id)).arrayBuffer());
    for (const bytes of [Buffer.from(payload, 'base64'), served]) {
      assert.deepEqual(bytes, clean);
      for (const [type, content] of [...droppedPngChunks, ['eXIf', Buffer.from(privateMetadata)], ['iCCP', Buffer.from('Display P3')]]) {
        assert.equal(bytes.includes(type), false, type);
        assert.equal(bytes.includes(content), false, type);
      }
    }
    assert.equal(message.attachments[0].byte_length, clean.length);
    for (const bytes of [Buffer.concat([clean, Buffer.from(privateMetadata)]), quadrantPng({ before: [pngChunk('PRVT', Buffer.from(privateMetadata))] })])
      assert.equal((await expectedJson(await upload(crypto.randomUUID(), { bytes }), 400)).error.code, 'invalid_image');
    assert.equal((await sql('SELECT COUNT(*) AS n FROM image_payloads')).results[0].n, 1);
  });

  test(`${backend}: validation, capped BLOB, quota competition, rollback and concurrent expiry`, async t => {
    const png = photoPng();
    const { call, upload, sql, db, storedBytes } = await harness(t, backend, { AGENTPEERCHAT_IMAGE_GLOBAL_BYTES: String(png.length) });
    const badCrc = Buffer.from(png); badCrc[30] ^= 1;
    for (const [input, status] of [
      [{ bytes: Buffer.from('<svg></svg>') }, 415], [{ bytes: Buffer.from('GIF89a'), mime: 'image/gif' }, 415],
      [{ bytes: Buffer.from('RIFF0000WEBP'), mime: 'image/webp' }, 415], [{ mime: 'image/jpeg' }, 415],
      [{ bytes: photoPng({ animated: true }) }, 415], [{ bytes: badCrc }, 400],
      [{ bytes: png.subarray(0, -3) }, 400], [{ bytes: Buffer.concat([png, Buffer.from('trailing')]) }, 400],
      [{ bytes: Buffer.from([255, 216, 255, 224, 0, 54, 0]) , mime: 'image/jpeg' }, 400],
      [{ bytes: photoPng({ width: 1921, height: 1 }) }, 413],
      [{ bytes: photoPng({ width: 1920, height: 1563 }) }, 413],
      [{ bytes: Buffer.alloc(200 * 1024 + 1) }, 413], [{ bytes: Buffer.alloc(209 * 1024) }, 413],
      [{ caption: '한'.repeat(167) }, 400], [{ multi: true }, 400]
    ]) await expectedJson(await upload(crypto.randomUUID(), input), status);
    assert.equal((await sql('SELECT COUNT(*) AS n FROM messages')).results[0].n, 0);
    await db.exec(`CREATE TRIGGER image_fault BEFORE INSERT ON image_payloads BEGIN SELECT RAISE(ABORT, 'test write failure'); END;`);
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
