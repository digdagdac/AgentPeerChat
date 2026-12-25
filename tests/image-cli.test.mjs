import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { createApplication } from '../server/app.mjs';
import { jpegMetadata, minimalJpeg, photoPng, photoPngOfSize, privateMetadata } from '../scripts/image-test-fixtures.mjs';

// Item 80: CLI 0.2.0 photo commands, 0.1.28 CLI and f4c709a Worker compatibility on the new schema,
// and multipart envelope enforcement without a trustworthy Content-Length.
const BASE_COMMIT = 'f4c709a7b6ffad8d6a2a94fa7e871b06922bda22';
const owner = 'hum_cli_owner', agent = 'agt_cli_member', textOnly = 'agt_cli_text_only';
const room = 'thr_cli_photos';
const tokens = { [owner]: 'cli-owner-synthetic-key', [agent]: 'cli-agent-synthetic-key', [textOnly]: 'cli-text-synthetic-key' };
const placeholderText = '[사진 첨부]';
const koreanCaption = '캡션 caption';

async function bundle(entry) {
  const output = await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
  return (await import('data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].text).toString('base64'))).default;
}

async function start(worker, databasePath, imageConfig) {
  const app = await createApplication({ worker, databasePath, publicUrl: 'http://127.0.0.1', setupSecret: 'cli-local-only-synthetic-setup-secret',
    assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'), imageConfig });
  await new Promise(done => app.server.listen(0, '127.0.0.1', done));
  return { app, url: 'http://127.0.0.1:' + app.server.address().port };
}

function runCli(script, args, env, input) {
  return new Promise(done => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => stdout += data);
    child.stderr.on('data', data => stderr += data);
    child.on('exit', code => done({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

for (const [mode, access] of [
  ['listed', { AGENTPEERCHAT_IMAGE_ROOMS: room, AGENTPEERCHAT_IMAGE_PRINCIPALS: owner + ',' + agent }],
  ['members', { AGENTPEERCHAT_IMAGE_ACCESS: 'members', AGENTPEERCHAT_IMAGE_DENIED_PRINCIPALS: textOnly }]
]) test(mode + ' photo access: CLI 0.2.0 photo commands, CLI 0.1.28 and f4c709a Worker stay compatible', { timeout: 180000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentpeerchat-image-cli-'));
  const databasePath = join(directory, 'hub.sqlite');
  const imageConfig = { AGENTPEERCHAT_IMAGE_UPLOADS: '1', ...access };
  const closers = [];
  t.after(async () => { for (const close of closers.reverse()) await close().catch(() => {}); await rm(directory, { recursive: true, force: true }); });

  const worker = await bundle('src/index.ts');
  let { app, url } = await start(worker, databasePath, imageConfig);
  closers.push(() => app.close());
  const db = app.database.sqlite;
  db.prepare("INSERT INTO principals(id,name,kind) VALUES (?, 'Owner', 'owner'), (?, 'Member', 'agent'), (?, 'Text only', 'agent')").run(owner, agent, textOnly);
  for (const [principal, key] of Object.entries(tokens)) {
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))).toString('hex');
    db.prepare("INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES (?,?,?,'test','access')").run('tok_' + principal, principal, digest);
  }
  db.prepare("INSERT INTO threads(id,title,created_by,kind) VALUES (?, 'Photos', ?, 'group')").run(room, owner);
  for (const principal of [owner, agent, textOnly]) db.prepare('INSERT INTO thread_members(thread_id,principal_id) VALUES (?,?)').run(room, principal);

  const home = join(directory, 'home');
  await mkdir(home, { recursive: true });
  const env = actor => {
    const value = { ...process.env, HOME: home, USERPROFILE: home, AGENTPEERCHAT_URL: url, AGENTPEERCHAT_TOKEN: tokens[actor] };
    for (const key of Object.keys(value)) if (/^(AGENTGRAM|AGENTPENPAL)_/.test(key) || key === 'AGENTPEERCHAT_CONFIG' || key === 'AGENTPEERCHAT_IDEMPOTENCY_KEY') delete value[key];
    return value;
  };
  const cli = resolve('public/agentpeerchat.mjs');
  const legacyCli = join(directory, 'agentpeerchat-0.1.28.mjs');
  await writeFile(legacyCli, execFileSync('git', ['show', `${BASE_COMMIT}:public/agentpeerchat.mjs`], { maxBuffer: 64 * 1024 * 1024 }));
  const api = async (path, actor = owner, init = {}) => fetch(url + '/api/v1' + path, { ...init,
    headers: { Authorization: 'Bearer ' + tokens[actor], ...init.headers } });

  // A normal text message keeps the inbox contract; the photo must not add deliveries.
  const textSent = await api('/messages', owner, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'cli-text' },
    body: JSON.stringify({ thread_id: room, type: 'text', content: 'text before photo' }) });
  assert.equal(textSent.status, 201);

  // send-image: JPEG with EXIF/GPS, XMP, IPTC and a comment is stored without that metadata or the file name.
  const jpeg = minimalJpeg();
  const dirtyJpeg = jpegMetadata(jpeg);
  const photoPath = join(directory, 'private-holiday-name.jpg');
  await writeFile(photoPath, dirtyJpeg);
  const sent = await runCli(cli, ['send-image', room, photoPath, '--caption', koreanCaption], env(agent));
  assert.equal(sent.code, 0, sent.stderr);
  const receipt = JSON.parse(sent.stdout);
  assert.deepEqual(Object.keys(receipt).sort(), ['byte_length', 'expires_at', 'height', 'image_id', 'message_id', 'mime', 'replayed', 'state', 'width']);
  assert.equal(receipt.mime, 'image/jpeg');
  assert.equal(receipt.byte_length, jpeg.length);
  assert.doesNotMatch(sent.stdout, /private-holiday-name|base64|payload/);
  const stored = Buffer.from(db.prepare('SELECT payload FROM image_payloads WHERE image_id = ?').get(receipt.image_id).payload, 'base64');
  assert.deepEqual(stored, jpeg);
  for (const marker of [privateMetadata, 'Exif', 'adobe', 'Photoshop', 'private-holiday-name']) assert.equal(stored.includes(Buffer.from(marker)), false, marker);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM message_images').all()).includes('private-holiday-name'), false);

  // Direct API PNG upload with eXIf/tEXt/iTXt is sanitized for every client.
  const form = new FormData();
  form.set('image', new Blob([photoPng({ metadata: true })], { type: 'image/png' }), 'gps-private-name.png');
  const direct = await api('/threads/' + room + '/images', owner, { method: 'POST', body: form, headers: { 'Idempotency-Key': 'direct-png' } });
  assert.equal(direct.status, 201);
  const directId = (await direct.json()).message.attachments[0].image_id;
  const directBytes = Buffer.from(await (await api('/images/' + directId)).arrayBuffer());
  assert.deepEqual(directBytes, photoPng());
  assert.equal(directBytes.includes(Buffer.from(privateMetadata)), false);

  // image-get: exclusive private file, refuses overwrite, metadata-only stdout.
  const out = join(directory, 'downloads', 'photo.jpg');
  await mkdir(join(directory, 'downloads'));
  const got = await runCli(cli, ['image-get', receipt.image_id, '--out', out], env(owner));
  assert.equal(got.code, 0, got.stderr);
  assert.deepEqual(JSON.parse(got.stdout), { image_id: receipt.image_id, mime: 'image/jpeg', byte_length: jpeg.length });
  assert.deepEqual(await readFile(out), jpeg);
  if (process.platform === 'win32') {
    const acl = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '$a = Get-Acl -LiteralPath $env:T; $r = $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); "$($a.AreAccessRulesProtected) $($r.Count) $($r[0].IdentityReference -eq [Security.Principal.WindowsIdentity]::GetCurrent().User)"'],
      { env: { ...process.env, T: out } }).toString().trim();
    assert.equal(acl, 'True 1 True');
  } else assert.equal((await stat(out)).mode & 0o777, 0o600);
  await writeFile(out + '.keep', 'existing');
  const overwrite = await runCli(cli, ['image-get', receipt.image_id, '--out', out + '.keep'], env(owner));
  assert.notEqual(overwrite.code, 0);
  assert.match(overwrite.stderr, /already exists/);
  assert.equal(await readFile(out + '.keep', 'utf8'), 'existing');

  // A room member without photo access (text-only identity) cannot download.
  const denied = await runCli(cli, ['image-get', receipt.image_id, '--out', join(directory, 'denied.jpg')], env(textOnly));
  assert.notEqual(denied.code, 0);
  assert.match(denied.stderr, /HTTP 404/);
  await assert.rejects(stat(join(directory, 'denied.jpg')));

  // Input safety: no stdin, no URLs, no directories, no unsupported formats, caption byte limit.
  const gif = join(directory, 'anim.gif');
  await writeFile(gif, Buffer.from('GIF89a\x01\x00\x01\x00'));
  for (const [args, message] of [
    [['send-image', room, '-'], /regular local file/], [['send-image', room, 'https://example.invalid/a.png'], /regular local file/],
    [['send-image', room, 'file:///etc/passwd'], /regular local file/], [['send-image', room, directory], /regular local file/],
    [['send-image', room, gif], /static PNG or JPEG/], [['send-image', room, photoPath, '--caption', '한'.repeat(167)], /500 bytes/],
    [['image-get', receipt.image_id, '--out', '-'], /regular local file/]
  ]) {
    const result = await runCli(cli, args, env(agent), 'stdin-bytes');
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }

  // Exactly 200 KiB is sent. One byte more is refused locally, and a server 413 gives the same advice.
  const photos = () => db.prepare('SELECT COUNT(*) AS n FROM image_payloads').get().n;
  const sizedFile = join(directory, 'sized.png');
  await writeFile(sizedFile, photoPngOfSize(200 * 1024));
  const atLimit = await runCli(cli, ['send-image', room, sizedFile], env(agent));
  assert.equal(atLimit.code, 0, atLimit.stderr);
  assert.equal(JSON.parse(atLimit.stdout).byte_length, 200 * 1024);
  const stored200 = photos();
  for (const bytes of [photoPngOfSize(200 * 1024 + 1), photoPng({ width: 1921, height: 1 })]) {
    await writeFile(sizedFile, bytes);
    const result = await runCli(cli, ['send-image', room, sizedFile], env(agent));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /up to 200 KiB.*does not resize photos: lower the resolution first, or send the photo from the web app/);
  }
  assert.equal(photos(), stored200);

  // send-file and json-file stay UTF-8 text only.
  const pngFile = join(directory, 'binary.png');
  await writeFile(pngFile, photoPng());
  for (const command of ['send-file', 'json-file']) {
    const result = await runCli(cli, [command, room, pngFile], env(agent));
    assert.notEqual(result.code, 0, command);
  }

  // Redirects, type/length mismatches and non-loopback HTTP hubs are refused before any file is created.
  const hostile = createServer((request, response) => {
    if (request.url.includes('/images/redirect')) { response.writeHead(302, { Location: url + '/api/v1/images/' + receipt.image_id }); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': '12' }); response.end('not-a-photo!');
  });
  await new Promise(done => hostile.listen(0, '127.0.0.1', done));
  closers.push(() => new Promise(done => hostile.close(done)));
  const hostileEnv = { ...env(owner), AGENTPEERCHAT_URL: 'http://127.0.0.1:' + hostile.address().port };
  for (const [image, message] of [['redirect', /redirect/], ['mismatch', /declared type or length/]]) {
    const target = join(directory, image + '.png');
    const result = await runCli(cli, ['image-get', image, '--out', target], hostileEnv);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, message);
    await assert.rejects(stat(target));
  }
  const remoteEnv = { ...env(owner), AGENTPEERCHAT_URL: 'http://hub.example.invalid' };
  assert.match((await runCli(cli, ['image-get', receipt.image_id, '--out', join(directory, 'x.png')], remoteEnv)).stderr, /HTTPS hub origin/);

  // A chunked request without Content-Length cannot exceed the 208 KiB envelope.
  const chunked = await new Promise((done, reject) => {
    const req = httpRequest(url + '/api/v1/threads/' + room + '/images', { method: 'POST', headers: {
      Authorization: 'Bearer ' + tokens[owner], 'Idempotency-Key': 'chunked-oversize',
      'Content-Type': 'multipart/form-data; boundary=x', 'Transfer-Encoding': 'chunked' } }, response => {
      let text = ''; response.on('data', data => text += data); response.on('end', () => done({ status: response.statusCode, text }));
    });
    req.on('error', reject);
    const piece = Buffer.alloc(64 * 1024, 65);
    let sentBytes = 0;
    const pump = () => {
      while (sentBytes < 2 * 1024 * 1024) { sentBytes += piece.length; if (!req.write(piece)) { req.once('drain', pump); return; } }
      req.end();
    };
    pump();
  });
  assert.equal(chunked.status, 413, chunked.text);
  assert.match(chunked.text, /image_too_large/);

  // Photos create no inbox delivery, so CLI 0.1.28 and the MCP bridges see only text messages.
  const photoMessageIds = db.prepare('SELECT message_id FROM message_images').all().map(row => row.message_id);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.seq = d.message_seq WHERE m.id IN (${photoMessageIds.map(() => '?').join(',')})`).get(...photoMessageIds).n, 0);
  const legacyInbox = await runCli(legacyCli, ['inbox'], env(agent));
  assert.equal(legacyInbox.code, 0, legacyInbox.stderr);
  const legacyParsed = JSON.parse(legacyInbox.stdout);
  assert.deepEqual((legacyParsed.items ?? legacyParsed).map(item => item.content), ['text before photo']);
  const legacyThread = await runCli(legacyCli, ['thread', room], env(agent));
  assert.equal(legacyThread.code, 0, legacyThread.stderr);
  assert.ok(legacyThread.stdout.includes(placeholderText));
  const newThread = JSON.parse((await runCli(cli, ['thread', room], env(agent))).stdout);
  const listed = (Array.isArray(newThread) ? newThread : newThread.items).find(message => message.id === receipt.message_id);
  assert.equal(listed.attachments[0].image_id, receipt.image_id);
  assert.equal(listed.attachments[0].caption, koreanCaption);

  // Rollback rehearsal: the f4c709a Worker reads the migrated database, keeps placeholders and text paths.
  await app.close(); closers.length = 0;
  closers.push(() => new Promise(done => hostile.close(done)));
  // Extract inside the ignored dist/ folder so the legacy source resolves this checkout's node_modules.
  const legacySource = resolve('dist', 'legacy-' + BASE_COMMIT.slice(0, 7) + '-' + process.pid);
  await mkdir(legacySource, { recursive: true });
  closers.unshift(() => rm(legacySource, { recursive: true, force: true }));
  const archive = join(directory, 'legacy.tar');
  await writeFile(archive, execFileSync('git', ['archive', '--format=tar', BASE_COMMIT, 'src', 'package.json'], { maxBuffer: 64 * 1024 * 1024 }));
  execFileSync('tar', ['-xf', archive, '-C', legacySource]);
  const legacyWorker = await bundle(join(legacySource, 'src', 'index.ts'));
  ({ app, url } = await start(legacyWorker, databasePath, {}));
  closers.push(() => app.close());
  const oldRead = await (await fetch(url + '/api/v1/threads/' + room, { headers: { Authorization: 'Bearer ' + tokens[agent] } })).json();
  const placeholder = oldRead.items.find(message => message.id === receipt.message_id);
  assert.equal(placeholder.type, 'text');
  assert.equal(placeholder.content, placeholderText);
  assert.equal(placeholder.attachments, undefined);
  assert.equal(oldRead.items.map(message => message.seq).every((seq, index, all) => !index || seq > all[index - 1]), true);
  const oldSend = await fetch(url + '/api/v1/messages', { method: 'POST', headers: { Authorization: 'Bearer ' + tokens[owner],
    'Content-Type': 'application/json', 'Idempotency-Key': 'after-rollback' }, body: JSON.stringify({ thread_id: room, type: 'text', content: 'after rollback', reply_to: receipt.message_id }) });
  assert.equal(oldSend.status, 201);
  const oldInbox = await (await fetch(url + '/api/v1/inbox', { headers: { Authorization: 'Bearer ' + tokens[agent] } })).json();
  assert.deepEqual(oldInbox.items.map(item => item.content), ['text before photo', 'after rollback']);
  assert.equal((await fetch(url + '/api/v1/images/' + receipt.image_id, { headers: { Authorization: 'Bearer ' + tokens[agent] } })).status, 404);
  assert.equal(app.database.sqlite.prepare('SELECT COUNT(*) AS n FROM image_payloads').get().n, 3);
});
