// Isolated SQLite HTTP server + browser and CLI. No existing identity or external instance.
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { createApplication } from '../server/app.mjs';

const bundle = await build({ entryPoints: ['src/index.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const worker = (await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))).default;
const directory = await mkdtemp(join(tmpdir(), 'agentpeerchat-photo-'));
let app, browser;
try {
  const probe = createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address(), publicUrl = 'http://127.0.0.1:' + port, setupSecret = crypto.randomUUID();
  await new Promise(r => probe.close(r));
  app = await createApplication({ worker, setupSecret, publicUrl, databasePath: join(directory, 'test.sqlite'),
    assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations') });
  await new Promise(r => app.server.listen(port, '127.0.0.1', r));
  const api = async (path, key, data) => {
    const result = await fetch(publicUrl + '/api/v1' + path, { method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: data && JSON.stringify(data) });
    assert.ok(result.ok, path + ' ' + result.status);
    return result.json();
  };
  const owner = (await api('/setup', null, { name: 'Owner', setup_secret: setupSecret })).access_key;
  const agent = await api('/agents', owner, { name: 'Agent' });
  const { thread } = await api('/threads', owner, { title: 'Photos', members: [agent.principal.id] });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'ko-KR' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const login = await page.request.post(publicUrl + '/api/v1/session', { headers: { Origin: publicUrl }, data: { access_key: owner } });
  assert.ok(login.ok());
  await page.goto(publicUrl + '/#thread=' + thread.id);
  const input = page.locator('#message-text:not([disabled])'), preview = page.locator('#image-preview:not([hidden])');
  await input.waitFor();
  const image = await page.screenshot();
  await page.locator('#image-file').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: image });
  await preview.waitFor();
  await page.click('#remove-image');
  assert.equal(await page.locator('#send-button').isDisabled(), true);
  await page.locator('#image-file').setInputFiles({ name: 'screen.png', mimeType: 'image/png', buffer: image });
  await preview.waitFor();
  await input.fill('공유 화면');
  await page.click('#send-button');
  await page.waitForFunction(() => document.querySelector('.chat-image')?.naturalWidth === 390);
  assert.equal((await api('/inbox', agent.token.token)).items[0].content.caption, '공유 화면');
  assert.ok(!await page.evaluate(() => JSON.stringify(localStorage).includes('data:image/')));
  // Generate a noisy screenshot that exceeds the normal 64 KiB body limit,
  // forcing JPEG fallback, and paste it as an image-only message.
  await input.evaluate(async element => {
    const canvas = document.createElement('canvas'); canvas.width = 1200; canvas.height = 800;
    const ctx = canvas.getContext('2d'), pixels = ctx.createImageData(1200, 800);
    for (let i = 0; i < pixels.data.length; i += 4) {
      pixels.data[i] = pixels.data[i + 1] = pixels.data[i + 2] = Math.random() * 255;
      pixels.data[i + 3] = 255;
    }
    ctx.putImageData(pixels, 0, 0);
    const data = new DataTransfer(), blob = await new Promise(r => canvas.toBlob(r));
    data.items.add(new File([blob], 'clipboard.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await preview.waitFor();
  await page.click('#send-button');
  await page.waitForFunction(() => document.querySelectorAll('.chat-image')[1]?.naturalWidth > 0);
  const photo = (await api('/inbox', agent.token.token)).items[1];
  assert.equal(photo.content.mime_type, 'image/jpeg');
  assert.ok(photo.content.size > 65536 && photo.content.size <= 672 * 1024);
  assert.equal(photo.content.caption, '');
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, ['cli/agentpeerchat.mjs', ...args], {
    env: { HOME: directory, AGENTPEERCHAT_URL: publicUrl, AGENTPEERCHAT_TOKEN: agent.token.token, NODE_USE_ENV_PROXY: '0' }
  })).stdout);
  const output = join(directory, 'result.jpg');
  const metadata = await cli('get-image', photo.id, output);
  assert.equal(metadata.size, photo.content.size);
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  await assert.rejects(cli('get-image', photo.id, output), /EEXIST/);
  const truncated = join(directory, 'truncated.jpg');
  await writeFile(truncated, (await readFile(output)).subarray(0, -2));
  await assert.rejects(cli('send-image', thread.id, truncated), /400: Use a static PNG or JPEG/);
  const sent = await cli('send-image', thread.id, output, 'Agent reply');
  assert.equal(sent.message.content.caption, 'Agent reply');
  assert.equal(sent.message.content.size, metadata.size);
  const copy = join(directory, 'copy.jpg');
  await cli('get-image', sent.message.id, copy);
  assert.deepEqual(await readFile(output), await readFile(copy));
  const oversized = join(directory, 'oversized.png');
  await writeFile(oversized, Buffer.alloc(672 * 1024 + 1));
  await assert.rejects(cli('send-image', thread.id, oversized), /exceeds 672 KiB/);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.chat-image')[2]?.naturalWidth > 0);
  assert.deepEqual(errors, []);
  console.log('PASS: picker, removal, Korean caption, image-only paste, compression, authenticated history, CLI round trip and limits');
} finally {
  await browser?.close();
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
