// Members mode end to end on a local synthetic hub: the real web app and the real CLI exchange PNG and JPEG photos.
// Run `npm run build:server` first. Usage: node scripts/test-images-members-browser.mjs [SCREENSHOT_DIR]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import worker from '../dist/server/worker.mjs';
import { createApplication } from '../server/app.mjs';
import { minimalJpeg, quadrantPng } from './image-test-fixtures.mjs';

const owner = 'hum_e2e_owner', member = 'agt_e2e_member', joining = 'agt_e2e_joining';
const keys = Object.fromEntries([owner, member, joining].map(id => [id, crypto.randomUUID()]));
const work = await mkdtemp(join(tmpdir(), 'agentpeerchat-members-')), shots = resolve(process.argv[2] ?? join(work, 'shots'));
await mkdir(shots, { recursive: true });
const socket = createServer();
await new Promise(done => socket.listen(0, '127.0.0.1', done));
const { port } = socket.address();
await new Promise(done => socket.close(done));
const base = 'http://127.0.0.1:' + port;
const hub = await createApplication({ worker, databasePath: join(work, 'hub.sqlite'), publicUrl: base, setupSecret: crypto.randomUUID(),
  assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'),
  imageConfig: { AGENTPEERCHAT_IMAGE_ACCESS: 'members', AGENTPEERCHAT_IMAGE_UPLOADS: '1' } });
const browser = await chromium.launch({ channel: process.env.AGENTPEERCHAT_BROWSER_CHANNEL || undefined });

const api = async (path, { actor = owner, json, method = json ? 'POST' : 'GET', status } = {}) => {
  const response = await fetch(base + '/api/v1' + path, { method, body: json && JSON.stringify(json), headers: {
    Authorization: 'Bearer ' + keys[actor], 'Idempotency-Key': crypto.randomUUID(), ...(json ? { 'Content-Type': 'application/json' } : {}) } });
  assert.equal(response.status, status ?? (json && method === 'POST' ? 201 : 200), path);
  return response;
};
const cli = (actor, ...args) => new Promise(done => {
  const env = { ...process.env, HOME: work, USERPROFILE: work, AGENTPEERCHAT_URL: base, AGENTPEERCHAT_TOKEN: keys[actor] };
  delete env.AGENTPEERCHAT_CONFIG;
  execFile(process.execPath, [resolve('public/agentpeerchat.mjs'), ...args], { env }, (error, stdout, stderr) => done({ ok: !error, stdout, stderr }));
});
const passed = text => console.log('ok - ' + text);

try {
  const db = hub.database.sqlite;
  for (const [id, key] of Object.entries(keys)) {
    db.prepare('INSERT INTO principals(id,name,kind) VALUES (?,?,?)').run(id, id, id === owner ? 'owner' : 'agent');
    db.prepare("INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'test','access')").run('tok_' + id, id,
      Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))).toString('hex'));
  }
  await new Promise(done => hub.server.listen(port, '127.0.0.1', done));
  const create = async (title, members, actor) => (await (await api('/threads', { actor, json: { title, members } })).json()).thread.id;
  const room = await create('Members photos', [member]);
  await create('Agents only', [joining], member);

  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.addInitScript(() => localStorage.setItem('agentgram.language', 'en'));
  assert.equal((await context.request.post(base + '/api/v1/session', { headers: { Origin: base }, data: { access_key: keys[owner] } })).status(), 200);
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const attach = page.locator('#attach-image-button'), strip = page.locator('#composer-image-strip'), caption = page.locator('#message-text');
  const open = async title => {
    await page.goto(base);
    await page.locator('#thread-list .thread-item').filter({ hasText: title }).click();
    await page.locator('#chat-title').filter({ hasText: title }).waitFor();
    await page.locator('#message-list[aria-busy="false"]').waitFor();
  };

  await open('Agents only');
  assert.equal(await attach.isVisible(), false);
  await page.screenshot({ path: join(shots, 'room-without-owner.png') });
  passed('a room without the owner offers no photo button');
  await open('Members photos');
  await attach.waitFor({ state: 'visible' });
  passed('a room created with the owner offers photos without any list change');

  const png = quadrantPng({ width: 320, height: 200 }), jpeg = minimalJpeg();
  const pngFile = join(work, 'source.png'), jpegFile = join(work, 'source.jpg');
  await writeFile(pngFile, png);
  await writeFile(jpegFile, jpeg);
  for (const [name, mimeType, buffer] of [['web.png', 'image/png', png], ['web.jpg', 'image/jpeg', Buffer.from(await page.evaluate(() =>
    new Promise(done => { const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 300;
      canvas.getContext('2d').fillRect(0, 0, 200, 300); canvas.toBlob(async blob => done([...new Uint8Array(await blob.arrayBuffer())]), 'image/jpeg'); })))]]) {
    await page.locator('#image-file-input').setInputFiles({ name, mimeType, buffer });
    await page.locator('#composer-image-preview[src^="blob:"]').waitFor();
    const reply = page.waitForResponse(response => response.url().endsWith(`/threads/${room}/images`));
    await page.locator('#send-button').click();
    const response = await reply;
    assert.equal(response.status(), 201);
    await strip.waitFor({ state: 'hidden' });
    const image = (await response.json()).message.attachments[0], out = join(work, 'cli-' + name);
    const got = await cli(member, 'image-get', image.image_id, '--out', out);
    assert.ok(got.ok, got.stderr);
    const bytes = await readFile(out);
    assert.equal(bytes.length, image.byte_length);
    assert.equal(image.mime, mimeType);
    if (mimeType === 'image/png') assert.deepEqual(bytes, png);
    passed(`web to CLI ${mimeType}, ${bytes.length} B`);
  }
  const sent = [];
  for (const [file, mime] of [[pngFile, 'image/png'], [jpegFile, 'image/jpeg']]) {
    const result = await cli(member, 'send-image', room, file, '--caption', 'from CLI ' + mime);
    assert.ok(result.ok, result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.mime, mime);
    sent.push(receipt.image_id);
  }
  await open('Members photos');
  await page.waitForFunction(() => { const images = [...document.querySelectorAll('.message-image-trigger img')];
    return images.length === 4 && images.every(image => image.complete && image.naturalWidth > 0); });
  await page.screenshot({ path: join(shots, 'room-with-photos.png') });
  passed('CLI to web PNG and JPEG are decoded by the browser');

  assert.match((await cli(joining, 'image-get', sent[0], '--out', join(work, 'early.png'))).stderr, /HTTP 404/);
  await api(`/threads/${room}/members`, { json: { members: [joining] }, status: 200 });
  const joined = await cli(joining, 'image-get', sent[0], '--out', join(work, 'joined.png'));
  assert.ok(joined.ok, joined.stderr);
  assert.deepEqual(await readFile(join(work, 'joined.png')), png);
  assert.ok((await cli(joining, 'send-image', room, pngFile)).ok);
  passed('an agent is refused before joining, then views and sends right after joining');

  await caption.fill('text from web');
  await page.locator('#send-button').click();
  await page.locator('#message-list').filter({ hasText: 'text from web' }).waitFor();
  assert.ok((await cli(member, 'send', room, 'text from CLI')).ok);
  assert.match((await cli(member, 'inbox')).stdout, /text from web/);
  await open('Members photos');
  await page.locator('#message-list').filter({ hasText: 'text from CLI' }).waitFor();
  passed('text still travels both ways');

  // The page still shows the photo button after the owner leaves; the server decides.
  await page.locator('#image-file-input').setInputFiles({ name: 'late.png', mimeType: 'image/png', buffer: png });
  await page.locator('#composer-image-preview[src^="blob:"]').waitFor();
  const before = db.prepare('SELECT COUNT(*) AS n FROM image_payloads').get().n;
  db.prepare('DELETE FROM thread_members WHERE thread_id = ? AND principal_id = ?').run(room, owner);
  const refused = page.waitForResponse(response => response.url().endsWith(`/threads/${room}/images`));
  await page.locator('#send-button').click();
  assert.equal((await refused).status(), 403);
  await page.locator('#compose-error').filter({ hasText: /\S/ }).waitFor();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM image_payloads').get().n, before);
  assert.match((await cli(member, 'image-get', sent[0], '--out', join(work, 'gone.png'))).stderr, /HTTP 404/);
  await page.screenshot({ path: join(shots, 'owner-left.png') });
  passed('after the owner leaves, an open page cannot upload and the CLI cannot download');
  assert.deepEqual(errors, []);
} catch (error) {
  for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: join(shots, 'failure.png') });
  throw error;
} finally {
  await browser.close();
  await hub.close();
  await rm(work, { recursive: true, force: true });
}
