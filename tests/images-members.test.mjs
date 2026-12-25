import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { SQLiteDatabase } from '../server/sqlite.mjs';
import { minimalJpeg, photoPng } from '../scripts/image-test-fixtures.mjs';

// AGENTPEERCHAT_IMAGE_ACCESS=members: photos follow room membership instead of the two ID lists.
const origin = 'https://members.invalid';
const owner = 'hum_owner', agent = 'agt_member', late = 'agt_late', textOnly = 'agt_text_only', human = 'hum_guest';
const tokenOf = id => 'synthetic-' + id;
const source = (await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
const worker = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
const migrations = (await readdir('migrations')).filter(file => file.endsWith('.sql')).sort();
const members = { AGENTPEERCHAT_IMAGE_ACCESS: 'members', AGENTPEERCHAT_IMAGE_UPLOADS: '1' };

async function harness(t, backend, settings = members) {
  let db;
  if (backend === 'd1') {
    const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'members', modules: true,
      script: 'export default { fetch() { return new Response("") } }', compatibilityDate: '2026-10-02', d1Databases: { DB: 'members-db' } }] }));
    t.after(() => mf.dispose());
    db = await mf.getD1Database('DB');
  } else { db = new SQLiteDatabase(':memory:'); t.after(() => db.close()); }
  for (const file of migrations) await db.exec((await readFile('migrations/' + file, 'utf8')).replace(/\r?\n/g, ' '));
  const sql = async (text, ...args) => (await db.prepare(text).bind(...args).all()).results;
  for (const [id, kind] of [[owner, 'owner'], [agent, 'agent'], [late, 'agent'], [textOnly, 'agent'], [human, 'human']]) {
    await sql('INSERT INTO principals(id,name,kind) VALUES (?,?,?)', id, id, kind);
    await sql("INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'test','access')", 'tok_' + id, id,
      Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tokenOf(id)))).toString('hex'));
  }
  // Runs `change` once, right before the first statement or batch whose SQL contains `marker`.
  let pending = null;
  const seen = [];
  const interrupt = async text => {
    if (!pending || !text.includes(pending.marker)) return;
    const { change } = pending;
    pending = null;
    await change();
  };
  const wrap = (text, args = []) => ({ text, args, bind: (...values) => wrap(text, values),
    async run(method, ...rest) {
      await interrupt(text); seen.push({ text, args });
      return db.prepare(text).bind(...args)[method](...rest);
    },
    first(...rest) { return this.run('first', ...rest); }, all() { return this.run('all'); } });
  const DB = { prepare: text => {
    const statement = wrap(text);
    const runnable = value => ({ ...value, bind: (...values) => runnable(value.bind(...values)),
      first: (...rest) => value.first(...rest), all: () => value.all(), run: () => value.run('run') });
    return runnable(statement);
  }, async batch(list) {
    await interrupt(list.map(item => item.text).join('\n'));
    seen.push(...list.map(({ text, args }) => ({ text, args })));
    return db.batch(list.map(({ text, args }) => db.prepare(text).bind(...args)));
  } };
  const env = { DB, SETUP_SECRET: 'local-only-synthetic-setup-value', ...settings };
  const call = (path, { actor = owner, json, key, headers, ...init } = {}) => worker.fetch(new Request(origin + '/api/v1' + path, {
    ...init, ...(json ? { body: JSON.stringify(json) } : {}), headers: { Authorization: 'Bearer ' + tokenOf(actor),
      ...(json ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}), ...headers } }), env, { waitUntil() {} });
  const upload = async (room, { actor = owner, key = crypto.randomUUID(), bytes = photoPng(), mime = 'image/png', headers } = {}) => {
    const form = new FormData();
    form.append('image', new Blob([bytes], { type: mime }), 'x');
    const wire = new Response(form);
    return call(`/threads/${room}/images`, { actor, key, method: 'POST', body: await wire.arrayBuffer(),
      headers: { 'Content-Type': wire.headers.get('Content-Type'), ...headers } });
  };
  const ok = async (response, status = 200) => {
    const value = await response.json();
    assert.equal(response.status, status, JSON.stringify(value));
    return value;
  };
  const room = async (ids, actor = owner) =>
    (await ok(await call('/threads', { actor, method: 'POST', json: { title: 'Room', members: ids } }), 201)).thread.id;
  const photo = async (id, options) => (await ok(await upload(id, options), 201)).message.attachments[0].image_id;
  // Every photo surface for one viewer: list, summary and detail flags, attachment metadata, download and upload.
  const surfaces = async (actor, id, image) => {
    await sql('DELETE FROM image_rates');
    const read = async path => { const response = await call(path, { actor }); return response.ok ? response.json() : null; };
    const list = await read('/threads'), summary = await read(`/threads/${id}/summary`), detail = await read('/threads/' + id);
    return { list: list?.items.find(item => item.id === id)?.image_upload_enabled ?? false,
      summary: summary?.thread.image_upload_enabled ?? false, detail: detail?.thread.image_upload_enabled ?? false,
      metadata: detail?.items.some(item => item.attachments?.[0].image_id === image) ?? false,
      download: (await call('/images/' + image, { actor })).status === 200, upload: (await upload(id, { actor })).status === 201 };
  };
  const expectPhotos = async (actor, id, image, allowed, note) => assert.deepEqual(await surfaces(actor, id, image),
    { list: allowed, summary: allowed, detail: allowed, metadata: allowed, download: allowed, upload: allowed }, note);
  return { call, upload, ok, room, photo, surfaces, expectPhotos, sql, db, env, seen,
    before(marker, change) { pending = { marker, change }; }, settled: () => pending === null };
}

for (const backend of process.env.AGENTPEERCHAT_TEST_BACKEND === 'sqlite' ? ['sqlite'] : ['d1', 'sqlite']) {
  test(`${backend}: a new room and a joining agent get photos at once; a room without the owner never does`, async t => {
    const { call, ok, room, photo, expectPhotos, sql } = await harness(t, backend);
    const id = await room([agent]), image = await photo(id);
    const jpeg = await photo(id, { actor: agent, bytes: minimalJpeg(), mime: 'image/jpeg' });
    assert.equal((await call('/images/' + jpeg)).headers.get('content-type'), 'image/jpeg');
    await expectPhotos(owner, id, image, true);
    await expectPhotos(agent, id, image, true);
    await expectPhotos(late, id, image, false, 'not joined yet');
    await ok(await call(`/threads/${id}/members`, { method: 'POST', json: { members: [late, human] } }));
    await expectPhotos(late, id, image, true, 'joined');
    await expectPhotos(human, id, image, true, 'human member');

    const direct = (await ok(await call('/threads', { actor: agent, method: 'POST', json: { kind: 'direct', members: [owner] } }), 201)).thread;
    assert.equal(direct.image_upload_enabled, true);

    const agentsOnly = (await ok(await call('/threads', { actor: agent, method: 'POST', json: { title: 'Agents', members: [late] } }), 201)).thread;
    assert.equal(agentsOnly.image_upload_enabled, false);
    const seeded = await photo(id, { actor: agent });
    await sql('UPDATE message_images SET thread_id = ? WHERE image_id = ?', agentsOnly.id, seeded);
    await sql('UPDATE messages SET thread_id = ? WHERE id = (SELECT message_id FROM message_images WHERE image_id = ?)', agentsOnly.id, seeded);
    for (const actor of [agent, owner]) {
      await expectPhotos(actor, agentsOnly.id, seeded, false, actor);
      await ok(await call('/images/' + seeded, { actor, method: 'DELETE', key: 'no-owner-' + actor }), 404);
    }
    // Reading a room never adds the owner to it.
    assert.deepEqual((await sql('SELECT principal_id FROM thread_members WHERE thread_id = ? ORDER BY principal_id', agentsOnly.id)).map(row => row.principal_id), [late, agent]);
    await ok(await call('/messages', { actor: agent, method: 'POST', key: 'text', json: { thread_id: agentsOnly.id, type: 'text', content: 'text still works' } }), 201);
  });

  test(`${backend}: leaving, deactivation, review role and owner changes close every surface`, async t => {
    const { call, ok, room, photo, expectPhotos, sql } = await harness(t, backend);
    const id = await room([agent, late]), image = await photo(id, { actor: agent });
    const without = async (undo, change, ...denied) => {
      await sql(...change);
      for (const actor of denied) {
        await expectPhotos(actor, id, image, false, change[0]);
        assert.notEqual((await call('/images/' + image, { actor, method: 'DELETE', key: crypto.randomUUID() })).status, 200, change[0]);
      }
      await sql(...undo);
      for (const actor of denied) await expectPhotos(actor, id, image, true, 'restored after ' + change[0]);
    };
    const add = who => ['INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)', id, who];
    const leave = who => ['DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?', id, who];
    const active = (who, value) => ['UPDATE principals SET active = ? WHERE id = ?', value, who];
    await without(add(agent), leave(agent), agent);
    await without(add(owner), leave(owner), owner, agent, late);
    await without(active(owner, 1), active(owner, 0), owner, agent, late);
    await without(active(agent, 1), active(agent, 0), agent);
    await ok(await call(`/threads/${id}/roles`, { method: 'PUT', json: { review: { principal_id: agent } } }));
    await expectPhotos(agent, id, image, false, 'reviewer');
    await expectPhotos(late, id, image, true, 'other members are unaffected');
    await ok(await call(`/threads/${id}/roles`, { method: 'PUT', json: { review: null } }));
    await expectPhotos(agent, id, image, true, 'no longer reviewer');
    // Only the current owner counts: a former owner in the room does not keep it open.
    await sql("UPDATE principals SET kind = 'human' WHERE id = ?", owner);
    await expectPhotos(agent, id, image, false, 'no current owner');
    await sql("UPDATE principals SET kind = 'owner' WHERE id = ?", human);
    await expectPhotos(agent, id, image, false, 'current owner is elsewhere');
    await sql(...add(human));
    await expectPhotos(agent, id, image, true, 'current owner joined');
  });

  test(`${backend}: access lost while a request is running stores, serves and deletes nothing`, async t => {
    const { call, upload, ok, room, photo, sql, before, settled } = await harness(t, backend);
    const id = await room([agent, late]), image = await photo(id, { actor: agent });
    const counts = async () => (await sql(`SELECT (SELECT COUNT(*) FROM messages) AS messages, (SELECT COUNT(*) FROM image_payloads) AS payloads,
      (SELECT COUNT(*) FROM image_delete_receipts) AS receipts, (SELECT SUM(images) FROM image_storage) AS images,
      (SELECT count FROM image_rates WHERE scope = 'upload-global') AS uploads`))[0];
    const start = { ...await counts() };
    const role = "INSERT INTO room_roles(thread_id,role,principal_id,updated_by,updated_at) VALUES (?, 'review', ?, ?, '2026-01-01')";
    for (const [change, undo] of [
      [['DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?', id, agent], ['INSERT INTO thread_members VALUES (?,?)', id, agent]],
      [['DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?', id, owner], ['INSERT INTO thread_members VALUES (?,?)', id, owner]],
      [['UPDATE principals SET active = 0 WHERE id = ?', agent], ['UPDATE principals SET active = 1 WHERE id = ?', agent]],
      [['UPDATE principals SET active = 0 WHERE id = ?', owner], ['UPDATE principals SET active = 1 WHERE id = ?', owner]],
      [["UPDATE tokens SET revoked_at = '2020-01-01' WHERE id = ?", 'tok_' + agent], ['UPDATE tokens SET revoked_at = NULL WHERE id = ?', 'tok_' + agent]],
      [[role, id, agent, owner], ['DELETE FROM room_roles WHERE thread_id = ?', id]]
    ]) {
      for (const [stage, marker, request, status] of [
        ['upload gate', 'AS allowed', () => upload(id, { actor: agent }), 403],
        ['upload commit', 'INSERT INTO messages', () => upload(id, { actor: agent }), 403],
        ['download', 'JOIN image_payloads', () => call('/images/' + image, { actor: agent }), 404],
        ['delete', 'INSERT OR IGNORE INTO image_delete_receipts', () => call('/images/' + image, { actor: agent, method: 'DELETE', key: 'raced' }), 404]
      ]) {
        before(marker, () => sql(...change));
        const response = await request(), note = stage + ': ' + change[0];
        assert.ok(settled(), note + ' was interrupted');
        assert.equal(response.status, status, note);
        await response.arrayBuffer();
        assert.deepEqual({ ...await counts() }, start, note);
        await sql(...undo);
      }
      // Attachment metadata is judged by its own query after the thread itself was read.
      before('JOIN message_images i', () => sql(...change));
      const page = await ok(await call('/threads/' + id, { actor: agent }));
      assert.ok(settled());
      assert.equal(page.items.some(item => item.attachments), false, 'metadata: ' + change[0]);
      await sql(...undo);
    }
    // The other active member can disappear too.
    const pair = await room([agent]);
    before('INSERT INTO messages', () => sql('UPDATE principals SET active = 0 WHERE id = ?', agent));
    await ok(await upload(pair), 403);
    await sql('UPDATE principals SET active = 1 WHERE id = ?', agent);
    await ok(await upload(id, { actor: agent }), 201);
  });

  test(`${backend}: sender, receiver-lease and reply limits still apply`, async t => {
    const { call, upload, ok, room, photo, sql } = await harness(t, backend);
    const id = await room([agent, late]), image = await photo(id, { actor: agent });
    await ok(await call('/images/' + image, { actor: late, method: 'DELETE', key: 'not-sender' }), 404);
    await ok(await call('/images/' + image, { actor: agent, method: 'DELETE', key: 'sender' }));
    await ok(await call('/images/' + await photo(id, { actor: agent }), { method: 'DELETE', key: 'owner' }));
    const lost = await ok(await upload(id, { actor: agent, headers: { 'X-AgentPeerChat-Receiver': 'stale' } }), 409);
    assert.equal(lost.error.code, 'receiver_lease_lost');
    await sql(`INSERT INTO room_reply_limits(thread_id,max_consecutive_agent,window_seconds,updated_by,updated_at) VALUES (?,1,60,?,'2026-01-01')`, id, owner);
    assert.equal((await ok(await upload(id, { actor: agent }), 429)).error.code, 'auto_reply_limited');
    await sql('DELETE FROM room_reply_limits');
    await sql("UPDATE image_rates SET count = 8 WHERE scope = 'upload-hour'");
    assert.equal((await ok(await upload(id, { actor: agent }), 429)).error.code, 'image_rate_limited');
  });

  test(`${backend}: denied IDs win, unset keeps the lists, and malformed settings close photos`, async t => {
    const { call, ok, room, photo, expectPhotos, env, sql } = await harness(t, backend);
    const id = await room([agent, textOnly]), image = await photo(id);
    await expectPhotos(textOnly, id, image, true, 'nothing is inferred from a name or description');
    env.AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS = textOnly;
    await expectPhotos(textOnly, id, image, false, 'denied');
    await expectPhotos(agent, id, image, true, 'others keep photos');
    await ok(await call('/messages', { actor: textOnly, method: 'POST', key: 'text', json: { thread_id: id, type: 'text', content: 'text only' } }), 201);
    env.AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS = 'agt_text';
    await expectPhotos(textOnly, id, image, true, 'a prefix is not an exact ID');
    for (const value of ['Text only', 'agt_text_only;agt_member', 'REPLACE_ME', '*']) {
      env.AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS = value;
      await expectPhotos(agent, id, image, false, 'malformed deny list ' + value);
    }
    delete env.AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS;
    Object.assign(env, { AGENTPEERCHAT_IMAGE_ROOMS: id, AGENTPEERCHAT_IMAGE_PRINCIPALS: [owner, textOnly].join() });
    for (const value of ['', 'Members', 'members ', 'all', '1', 'list']) {
      env.AGENTPEERCHAT_IMAGE_ACCESS = value;
      await expectPhotos(owner, id, image, false, 'unknown mode ' + JSON.stringify(value));
    }
    delete env.AGENTPEERCHAT_IMAGE_ACCESS;
    await expectPhotos(textOnly, id, image, true, 'listed');
    await expectPhotos(agent, id, image, false, 'not listed');
    env.AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS = textOnly;
    await expectPhotos(textOnly, id, image, false, 'denied beats listed');
    // The list mode never asked for the owner to be in the room, and still does not.
    delete env.AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS;
    await sql('DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?', id, owner);
    await expectPhotos(textOnly, id, image, true, 'listed room without the owner');
  });

  test(`${backend}: closing uploads (R0) keeps viewing, deletion, receipts and 14-day expiry`, async t => {
    const { call, upload, ok, room, photo, surfaces, env, sql } = await harness(t, backend);
    const id = await room([agent]), kept = await photo(id, { key: 'kept' }), expiring = await photo(id);
    const [{ expires_at: expiry }] = await sql('SELECT expires_at FROM message_images WHERE image_id = ?', kept);
    assert.ok(Math.abs(Date.parse(expiry) - Date.now() - 14 * 86400000) < 60000);
    env.AGENTPEERCHAT_IMAGE_UPLOADS = '0';
    assert.deepEqual(await surfaces(agent, id, kept), { list: false, summary: false, detail: false, metadata: true, download: true, upload: false });
    assert.equal((await ok(await upload(id, { key: 'kept' }))).replayed, true);
    // An agent that joins while uploads are closed can view, not send.
    await ok(await call(`/threads/${id}/members`, { method: 'POST', json: { members: [late] } }));
    assert.deepEqual(await surfaces(late, id, kept), { list: false, summary: false, detail: false, metadata: true, download: true, upload: false });
    await ok(await call('/images/' + kept, { method: 'DELETE', key: 'closed-delete' }));
    await ok(await call('/images/' + kept), 404);
    await sql("UPDATE message_images SET expires_at = '2000-01-01T00:00:00.000Z' WHERE image_id = ?", expiring);
    await ok(await call('/images/' + expiring), 404);
    await worker.scheduled({ scheduledTime: Date.now(), cron: '*/15 * * * *' }, env, { waitUntil() {} });
    assert.equal((await sql('SELECT COUNT(*) AS n FROM image_payloads'))[0].n, 0);
  });

  test(`${backend}: 100 rooms are judged by one indexed query without extra writes`, async t => {
    const { call, ok, room, photo, sql, db, seen } = await harness(t, backend);
    const id = await room([agent]), image = await photo(id);
    for (let index = 0; index < 99; index++) {
      await sql("INSERT INTO threads(id,title,created_by,kind) VALUES (?, 'Room', ?, 'group')", 'thr_' + index, agent);
      for (const who of index % 2 ? [agent, owner] : [agent, late]) await sql('INSERT INTO thread_members VALUES (?,?)', 'thr_' + index, who);
    }
    seen.length = 0;
    const { items } = await ok(await call('/threads?limit=100', { actor: agent }));
    assert.equal(items.length, 100);
    assert.equal(items.filter(item => item.image_upload_enabled).length, 50);
    const listed = seen.filter(({ text }) => text.includes('room_owner'));
    assert.equal(listed.length, 1);
    assert.equal(seen.some(({ text }) => /^\s*(?:INSERT|UPDATE|DELETE)/i.test(text)), false);
    seen.length = 0;
    await ok(await call('/threads/' + id, { actor: agent }));
    assert.equal((await call('/images/' + image, { actor: agent })).status, 200);
    await photo(id, { actor: agent });
    const judged = [...listed, ...seen.filter(({ text }) => text.includes('room_owner'))];
    assert.ok(judged.length >= 7);
    // Every insert into messages plans "SCAN messages" for its own reply_to foreign key, with or without photos.
    const tables = /^SCAN (?:tm|p|t|om|room_owner|rr|peer|pp|i|m|b|principals|thread_members|tokens|message_images|image_payloads)\b/;
    for (const { text, args } of judged) {
      const plan = (await db.prepare('EXPLAIN QUERY PLAN ' + text).bind(...args).all()).results.map(row => row.detail);
      assert.deepEqual(plan.filter(line => tables.test(line)), [], text);
      assert.ok(plan.some(line => /SEARCH room_owner USING .*INDEX/.test(line)), plan.join('\n'));
      assert.ok(plan.some(line => /SEARCH om USING .*INDEX/.test(line)), plan.join('\n'));
    }
  });
}
