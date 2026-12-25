import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import worker from '../dist/server/worker.mjs';
import { createApplication } from '../server/app.mjs';
import { chromaChunk, cicpChunk, droppedPngChunks, exifChunk, gammaChunk, iccpChunk, jpegMetadata, photoPng, photoPngOfSize,
  pngChunk, pngChunkTypes, privateMetadata, quadrantPng } from './image-test-fixtures.mjs';

const shotDir = resolve(process.argv[2] ?? join(tmpdir(), 'agentpeerchat-photo-screenshots'));
const work = await mkdtemp(join(tmpdir(), 'agentpeerchat-photo-web-'));
await mkdir(shotDir, { recursive: true });
const browser = await chromium.launch({ channel: process.env.AGENTPEERCHAT_BROWSER_CHANNEL || undefined });
const owner = 'hum_visual_owner', peer = 'agt_visual_peer';
const room = 'thr_visual_photos', disabled = 'thr_visual_text', direct = 'thr_visual_dm';

async function port() {
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const value = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return value;
}

async function screenshots(width, height, variant) {
  const base = `http://127.0.0.1:${await port()}`;
  const accessKey = crypto.randomUUID();
  const application = await createApplication({ worker, databasePath: join(work, variant + '.sqlite'), publicUrl: base,
    setupSecret: crypto.randomUUID(), assetsDirectory: resolve('public'), migrationsDirectory: resolve('migrations'),
    imageConfig: { AGENTPEERCHAT_IMAGE_UPLOADS: '1', AGENTPEERCHAT_IMAGE_ROOMS: room, AGENTPEERCHAT_IMAGE_PRINCIPALS: owner + ',' + peer } });
  const db = application.database.sqlite;
  db.prepare("INSERT INTO principals(id,name,kind) VALUES (?, '오너', 'owner'), (?, '검수 에이전트', 'agent')").run(owner, peer);
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessKey))).toString('hex');
  db.prepare("INSERT INTO tokens(id,principal_id,hash,label,kind) VALUES ('tok_visual',?,?,'test','access')").run(owner, digest);
  db.prepare("INSERT INTO threads(id,title,created_by,kind,workroom_mode) VALUES (?, '사진 검수 작업방', ?, 'group', 1), (?, '텍스트 전용 방', ?, 'group', 0), (?, '검수 에이전트', ?, 'direct', 0)").run(room, owner, disabled, owner, direct, owner);
  const insertMember = db.prepare('INSERT INTO thread_members(thread_id, principal_id) VALUES (?,?)');
  for (const id of [room, disabled, direct]) for (const principal of [owner, peer]) insertMember.run(id, principal);
  await new Promise(resolve => application.server.listen(Number(new URL(base).port), '127.0.0.1', resolve));
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width === 390, hasTouch: width === 390, acceptDownloads: true });
  await context.addInitScript(() => localStorage.setItem('agentgram.language', 'ko'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const attach = page.locator('#attach-image-button'), input = page.locator('#image-file-input'), caption = page.locator('#message-text');
  const send = page.locator('#send-button'), strip = page.locator('#composer-image-strip'), viewer = page.locator('#image-lightbox');
  const remove = page.locator('#composer-image-remove'), retry = page.locator('#composer-image-retry'), counter = page.locator('#compose-counter');
  const error = page.locator('#compose-error'), ready = page.locator('#composer-image-preview[src^="blob:"]');
  const shot = async id => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, id);
    // The composer error sits in normal flow inside the form and never covers the reply-limit bar.
    const overlap = await page.evaluate(() => {
      const error = document.querySelector('#compose-error'), limit = document.querySelector('#reply-limit');
      if (!error?.textContent || !limit || limit.hidden) return false;
      const a = error.getBoundingClientRect(), b = limit.getBoundingClientRect();
      return getComputedStyle(error).position !== 'static' || (a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left);
    });
    assert.equal(overlap, false, id + ' compose error overlaps the reply-limit bar');
    await page.screenshot({ path: join(shotDir, variant + '-' + id + '.png'), animations: 'disabled' });
  };
  const api = async (path, init = {}) => {
    const response = await fetch(base + '/api/v1' + path, {
      ...init, headers: { Authorization: 'Bearer ' + accessKey, 'Idempotency-Key': crypto.randomUUID(), ...init.headers }
    });
    assert.ok(response.ok, `${path} ${response.status}: ${response.ok ? '' : await response.text()}`);
    return response;
  };
  async function renderFixture(w, h, format = 'image/png') {
    const encoded = await page.evaluate(({ w, h, format }) => {
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#172137'; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#263753'; ctx.fillRect(8, 8, w - 16, Math.min(55, h / 4));
      ctx.fillStyle = '#dce8ff'; ctx.font = `600 ${Math.max(14, Math.floor(w / 32))}px Arial`;
      ctx.fillText('Preview · Responsive layout', 20, Math.min(40, h / 6));
      for (let y = Math.min(84, h / 3); y < h - 26; y += 37) {
        ctx.fillStyle = y % 2 ? '#283d54' : '#264157';
        ctx.fillRect(18, y, w - 36, 24);
        ctx.fillStyle = '#9cb9dd'; ctx.fillRect(27, y + 8, (w - 60) * ((y % 17) + 25) / 50, 6);
      }
      ctx.fillStyle = '#90cebc'; ctx.fillRect(18, h - 17, w - 36, 5);
      return canvas.toDataURL(format).split(',')[1];
    }, { w, h, format });
    return Buffer.from(encoded, 'base64');
  }
  const select = async name => {
    const thread = page.locator('#thread-list .thread-item').filter({ hasText: name });
    if (!(await thread.isVisible())) await page.locator('#chat-back').click();
    await thread.click();
    await page.locator('#chat-title').filter({ hasText: name }).waitFor();
    await page.locator('#message-list[aria-busy="false"]').waitFor();
  };
  async function seed(bytes, text, mime = 'image/png') {
    const form = new FormData();
    form.set('image', new Blob([bytes], { type: mime }), 'private-original-name.png');
    if (text) form.set('caption', text);
    const result = await (await api('/threads/' + room + '/images', { method: 'POST', body: form })).json();
    return result.message;
  }
  async function selectFile(buffer, mimeType = 'image/png') {
    await input.setInputFiles({ name: 'original-filename-private.png', mimeType, buffer });
  }
  const dispatchFiles = async (type, buffers) => {
    const transfer = await page.evaluateHandle(({ buffers }) => {
      const transfer = new DataTransfer();
      for (const bytes of buffers) transfer.items.add(new File([Uint8Array.from(bytes)], 'private.png', { type: 'image/png' }));
      return transfer;
    }, { buffers: buffers.map(buffer => Array.from(buffer)) });
    if (type === 'paste') await caption.evaluate((node, clipboardData) =>
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })), transfer);
    else await page.locator('.chat-panel').dispatchEvent(type, { dataTransfer: transfer });
    await transfer.dispose();
  };
  async function modalFocus() {
    assert.equal(await page.evaluate(() => document.activeElement.id), 'lightbox-close');
  }
  // A small enough PNG is uploaded byte for byte; every other file is redrawn. Both must look like the source.
  async function originals() {
    const extras = droppedPngChunks.map(([type, content]) => pngChunk(type, content));
    const wide = await renderFixture(2000, 1000), photo = await renderFixture(320, 700, 'image/jpeg');
    const cases = [
      ['plain', quadrantPng(), true], ['204800 bytes', photoPngOfSize(204_800), true], ['1920 px', quadrantPng({ width: 1920, height: 40 }), true],
      ['3000000 pixels', quadrantPng({ width: 1875, height: 1600 }), true], ['metadata', quadrantPng({ before: extras, after: extras }), true],
      ['16-bit', quadrantPng({ depth: 16 }), true], ['interlaced', quadrantPng({ interlace: 1 }), true], ['palette', quadrantPng({ color: 3 }), true],
      ['gAMA only', quadrantPng({ before: [gammaChunk] }), true], ['cHRM only', quadrantPng({ before: [chromaChunk] }), true],
      ['gAMA and cHRM', quadrantPng({ before: [gammaChunk, chromaChunk] }), true],
      ['204801 bytes', photoPngOfSize(204_801), false], ['1921 px', quadrantPng({ width: 1921, height: 40 }), false], ['2000x1000', wide, false],
      ['1920x1600', quadrantPng({ width: 1920, height: 1600 }), false], ['1920x1563', quadrantPng({ width: 1920, height: 1563 }), false],
      ['iCCP', quadrantPng({ before: [iccpChunk()] }), false], ['cICP', quadrantPng({ before: [cicpChunk] }), false],
      ['eXIf rotated', quadrantPng({ before: [exifChunk(6)] }), false], ['bad text CRC', (() => { const bytes = quadrantPng({ before: extras }); bytes[45] ^= 1; return bytes; })(), false],
      ['jpeg', photo, false, 'image/jpeg']
    ];
    const draw = (a, b) => page.evaluate(async files => {
      const [a, b] = await Promise.all(files.map(async data => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), char => char.charCodeAt(0))]), { imageOrientation: 'from-image' });
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
        const at = (x, y) => [...ctx.getImageData(Math.floor(bitmap.width * x), Math.floor(bitmap.height * y), 1, 1).data];
        return { size: [bitmap.width, bitmap.height], corners: [at(.25, .25), at(.75, .25), at(.25, .75), at(.75, .75)], all: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data };
      }));
      const same = a.all.length === b.all.length && a.all.every((value, i) => value === b.all[i]);
      return { from: a.size, to: b.size, corners: a.corners, same, drift: Math.max(...a.corners.flat().map((value, i) => Math.abs(value - b.corners.flat()[i]))) };
    }, [a, b].map(bytes => bytes.toString('base64')));
    await page.evaluate(() => {
      const append = FormData.prototype.append;
      FormData.prototype.append = function (name, value, ...rest) {
        if (name === 'image') window.testUpload = value;
        return append.call(this, name, value, ...rest);
      };
    });
    for (const [name, bytes, asIs, mime = 'image/png'] of cases) {
      db.exec('DELETE FROM image_rates');
      await selectFile(bytes, mime);
      await ready.waitFor();
      const reply = page.waitForResponse(response => response.url().endsWith('/threads/' + room + '/images') && response.request().method() === 'POST');
      await send.click();
      const response = await reply;
      assert.equal(response.status(), 201, name);
      await strip.waitFor({ state: 'hidden' });
      const posted = Buffer.from(await page.evaluate(async () => [...new Uint8Array(await window.testUpload.arrayBuffer())]));
      assert.equal(posted.equals(bytes), asIs, name);
      const [image] = (await response.json()).message.attachments;
      const stored = Buffer.from(await (await api('/images/' + image.image_id)).arrayBuffer());
      const look = await draw(bytes, stored);
      // The profile and the rotation really change the source, so an equal result proves they were applied.
      if (['iCCP', 'cICP'].includes(name)) assert.ok(look.corners[0][0] > 210 && look.corners[0][1] < 30, name + ' profile ' + look.corners[0]);
      if (name === 'eXIf rotated') assert.deepEqual(look.corners[0].slice(0, 3), [40, 40, 200], name);
      if (asIs) assert.ok(look.same && image.mime === 'image/png', name + ' pixels');
      else if (name !== '204801 bytes') assert.ok(look.drift <= (image.mime === 'image/png' ? 2 : 12), name + ' look ' + JSON.stringify(look));
      if (image.mime === 'image/png') assert.ok(pngChunkTypes(stored).every(type => ['IHDR', 'PLTE', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'pHYs', 'IDAT', 'IEND'].includes(type)), name);
      for (const [type, content] of droppedPngChunks) assert.equal(stored.includes(content), false, name + ' ' + type);
      assert.equal(stored.includes(privateMetadata), false, name);
      assert.ok(Math.max(...look.to) <= 1920 && look.to[0] * look.to[1] <= 3_000_000 && stored.length <= 204_800, name);
      console.log(`  ${asIs ? 'original' : 'redrawn '} ${name}: ${bytes.length} B ${look.from.join('x')} -> ${image.mime} ${stored.length} B ${look.to.join('x')}${asIs ? ', same pixels' : ', drift ' + look.drift}`);
    }
    const broken = quadrantPng({ width: 200, height: 200 }), start = broken.indexOf('IDAT');
    const undecodable = Buffer.concat([broken.subarray(0, start - 4), pngChunk('IDAT', Buffer.concat([Buffer.from([0x78, 0x9c]), Buffer.alloc(60, 0xff)])), pngChunk('IEND', Buffer.alloc(0))]);
    for (const [name, bytes, text] of [['animated', photoPng({ animated: true }), '정적 PNG 또는 JPEG'],
      ['undecodable', undecodable, '읽을 수 없습니다'], ['trailing data', Buffer.concat([quadrantPng(), Buffer.from(privateMetadata)]), '읽을 수 없습니다']]) {
      await selectFile(bytes);
      await error.filter({ hasText: text }).waitFor();
      assert.equal(await strip.isVisible(), false, name);
      console.log('  refused  ' + name);
    }
  }
  try {
    const login = await context.request.post(base + '/api/v1/session', { headers: { Origin: base }, data: { access_key: accessKey } });
    assert.equal(login.status(), 200);
    await page.goto(base + '/#thread=' + disabled);
    await page.locator('#chat-title').filter({ hasText: '텍스트 전용 방' }).waitFor();
    assert.equal(await attach.isVisible(), false);
    assert.equal(await page.locator('#image-drop-overlay').isVisible(), false);
    await shot('V01');
    await select('사진 검수 작업방');
    await attach.waitFor({ state: 'visible' });

    const landscape = await renderFixture(880, 500);
    const jpeg = jpegMetadata(await renderFixture(320, 700, 'image/jpeg'));
    const dirty = photoPng({ width: 100, height: 60, metadata: true });
    const chooser = page.waitForEvent('filechooser');
    await attach.click();
    await (await chooser).setFiles({ name: 'original-filename-private.jpeg', mimeType: 'image/jpeg', buffer: jpeg });
    await ready.waitFor();
    await caption.fill('레이아웃 확인용 사진입니다. 별도 텍스트로 작업을 요청할게요.');
    assert.equal(await page.locator('#workroom-non-transition-hint').isVisible(), false);
    assert.equal(await counter.isVisible(), true);
    assert.equal(await page.locator('#composer-image-preview').getAttribute('alt'), '첨부 예정 사진 미리보기');
    assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => /레이아웃 확인용|original-filename-private|blob:/.test(value))), false);
    await shot('V02');
    await caption.fill('한'.repeat(167));
    assert.equal(await send.isDisabled(), true);
    await caption.fill('');
    assert.equal(await send.isEnabled(), true);
    assert.equal(await page.locator('#mention-button').isDisabled(), true);
    await shot('V03');
    const reply = page.waitForResponse(response => response.url().endsWith('/threads/' + room + '/images') && response.request().method() === 'POST');
    await send.click();
    const sent = (await (await reply).json()).message;
    const stored = Buffer.from(await (await api('/images/' + sent.attachments[0].image_id)).arrayBuffer());
    assert.equal(stored.includes(privateMetadata), false);
    assert.equal(stored.includes(Buffer.from('Exif\0\0')), false);
    await strip.waitFor({ state: 'hidden' });

    await dispatchFiles('dragenter', [dirty]);
    await page.locator('#image-drop-overlay').waitFor();
    await shot('V04-drop');
    await page.evaluate(() => {
      const encode = window.createImageBitmap;
      window.createImageBitmap = async (...args) => {
        await new Promise(resolve => { window.finishTestEncode = resolve; });
        return encode(...args);
      };
    });
    await dispatchFiles('drop', [dirty, dirty]);
    await page.locator('#composer-image-title').filter({ hasText: '제거하는 중' }).waitFor();
    await shot('V04');
    await page.waitForFunction(() => typeof window.finishTestEncode === 'function');
    await select('텍스트 전용 방');
    await page.evaluate(() => window.finishTestEncode());
    assert.equal(await strip.isVisible(), false);
    await page.reload();
    await page.locator('#chat-title').filter({ hasText: '텍스트 전용 방' }).waitFor();
    await select('사진 검수 작업방');
    await attach.waitFor();
    await dispatchFiles('paste', [dirty]);
    await ready.waitFor();
    await remove.click();
    const typed = '사진 거절 뒤에도 남아야 하는 입력 중인 글';
    await caption.fill(typed);
    await selectFile(Buffer.from('GIF89a'), 'image/gif');
    await error.filter({ hasText: '정적 PNG 또는 JPEG' }).waitFor();
    assert.equal(await caption.inputValue(), typed, 'an unsupported file must not wipe typed text');
    assert.equal(await page.evaluate(text => Object.values(localStorage).some(value => value.includes(text)), typed), true,
      'the text draft survives an unsupported file');
    await caption.fill('');
    await shot('V05-format');
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(64 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' }));
      document.querySelector('.chat-panel').dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true }));
    });
    await error.filter({ hasText: '200 KiB' }).waitFor();
    await shot('V05-oversized');
    await selectFile(landscape);
    await ready.waitFor();

    const uploadPath = '**/api/v1/threads/' + room + '/images';
    for (const [status, code, text, label] of [
      [409, 'image_storage_full', '사진 저장 공간 한도', 'V05-storage'],
      [429, 'image_rate_limited', '후 다시 시도', 'V05-rate']
    ]) {
      await page.route(uploadPath, route => route.fulfill({ status, headers: status === 429 ? { 'Retry-After': '3' } : {},
        json: { error: { code } } }), { times: 1 });
      await send.click();
      await error.filter({ hasText: text }).waitFor();
      assert.doesNotMatch(await error.innerText(), /R2|upgrade|유료|image_/i);
      await shot(label);
    }
    await page.waitForFunction(() => !document.querySelector('#composer-image-retry').disabled);
    await caption.fill('재시도 중에 입력한 사진 설명입니다. 같은 사진과 설명으로 중복 없이 복구됩니다.');
    let firstKey, secondKey;
    await page.route(uploadPath, async route => {
      firstKey = route.request().headers()['idempotency-key'];
      assert.equal((await route.fetch()).status(), 201);
      await route.abort('failed');
    }, { times: 1 });
    await retry.click();
    await error.filter({ hasText: '전송 결과를 확인하지 못했습니다' }).waitFor();
    await shot('V05');
    await page.route(uploadPath, async route => {
      secondKey = route.request().headers()['idempotency-key'];
      await route.continue();
    }, { times: 1 });
    const retried = page.waitForResponse(response => response.url().endsWith('/threads/' + room + '/images') && response.status() === 200);
    await retry.click();
    assert.equal((await (await retried).json()).replayed, true);
    assert.equal(firstKey, secondKey);
    await strip.waitFor({ state: 'hidden' });

    const showLandscape = await seed(landscape, '작업방 화면의 가로 레이아웃입니다.');
    const showPortrait = await seed(jpeg, '', 'image/jpeg');
    await page.reload();
    await page.locator('#chat-title').filter({ hasText: '사진 검수 작업방' }).waitFor();
    const card = id => page.locator(`[data-message-id="${id}"]`);
    const primary = card(showLandscape.id).locator('.message-image-trigger');
    const portrait = card(showPortrait.id).locator('.message-image-trigger');
    await primary.waitFor(); await portrait.waitFor();
    await page.waitForFunction(ids => ids.every(id => document.querySelector(`[data-message-id="${id}"] img`)?.naturalWidth > 0), [showLandscape.id, showPortrait.id]);
    assert.equal(await primary.locator('img').evaluate(img => getComputedStyle(img).objectFit), 'contain');
    assert.equal(await card(showPortrait.id).locator('.message-image-caption').count(), 0);
    assert.doesNotMatch(await card(showLandscape.id).innerText(), /\[사진 첨부\]/);
    await shot('V06');
    await primary.focus();
    await page.keyboard.press('Enter');
    await viewer.waitFor();
    await modalFocus();
    const box = await viewer.boundingBox();
    if (width === 390) { assert.equal(box.width, 390); assert.equal(box.height, height); }
    else { assert.ok(box.width <= 1040); assert.ok(box.x > 0); }
    await shot('V07');
    const download = page.waitForEvent('download');
    await page.locator('#lightbox-save').click();
    const file = await download;
    assert.equal(file.suggestedFilename(), 'image.png');
    assert.deepEqual(await readFile(await file.path()), landscape);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    assert.equal(await primary.evaluate(element => element === document.activeElement), true);
    await primary.click();
    await page.locator('#lightbox-delete').click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'lightbox-delete-cancel');
    await shot('V08');
    await page.keyboard.press('Escape');
    assert.equal(await viewer.isVisible(), true);
    assert.equal(await page.locator('#lightbox-delete-confirm').isVisible(), false);
    await page.keyboard.press('Escape');
    await viewer.waitFor({ state: 'hidden' });
    await primary.click();
    await page.locator('#lightbox-delete').click();
    await page.locator('#lightbox-delete-submit').click();
    await card(showLandscape.id).locator('.message-image-placeholder').filter({ hasText: '삭제된 사진' }).waitFor();
    await shot('V08-removed');

    const expired = await seed(photoPng(), 'Expired caption');
    const denied = await seed(photoPng(), 'Revoked photo');
    db.prepare("UPDATE message_images SET expires_at = '2000-01-01T00:00:00.000Z' WHERE image_id = ?").run(expired.attachments[0].image_id);
    await page.route('**/api/v1/images/' + denied.attachments[0].image_id,
      route => route.fulfill({ status: 404, json: { error: { code: 'not_found' } } }));
    await page.reload();
    await card(expired.id).locator('.message-image-placeholder').filter({ hasText: '만료된 사진' }).waitFor();
    await card(denied.id).locator('.message-image-placeholder').filter({ hasText: '불러올 수 없습니다' }).waitFor();
    assert.equal(await card(expired.id).locator('.message-photo-content img').count(), 0);
    assert.equal(await card(denied.id).locator('.message-photo-content img').count(), 0);
    for (const id of [expired.id, denied.id, showLandscape.id])
      assert.equal(await card(id).locator('[data-photo-content]:visible').count(), 0, 'photo-only actions stay hidden on unavailable cards');
    assert.equal(await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async key => (await (await caches.open(key)).keys()).map(req => req.url)))).flat().some(url => url.includes('/api/'))), false);
    await shot('V09');
    const locale = page.locator('select[data-language-switch]').first();
    await shot('V10');
    for (const [lang, label] of [['en', 'Attach photo'], ['zh', '添加图片']]) {
      // On a phone an open room covers the app bar, so the language is changed from the list.
      if (width === 390) await page.locator('#chat-back').click();
      await locale.selectOption(lang);
      if (width === 390) await select('사진 검수 작업방');
      assert.equal(await attach.getAttribute('aria-label'), label);
      await shot('V10-' + lang);
      await page.evaluate(() => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(64 * 1024 * 1024 + 1)], 'large.png', { type: 'image/png' }));
        document.querySelector('.chat-panel').dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true }));
      });
      await error.filter({ hasText: lang === 'en' ? 'exceeds the 200 KiB limit' : '超过 200 KiB' }).waitFor();
      await shot('V05-oversized-' + lang);
    }
    await select('검수 에이전트');
    await caption.fill('Existing DM text');
    await send.click();
    await page.locator('.bubble').filter({ hasText: 'Existing DM text' }).waitFor();
    await shot('V10-dm');
    if (width !== 390) {
      await locale.selectOption('ko');
      await select('사진 검수 작업방');
      await attach.waitFor();
      await originals();
    }
    assert.deepEqual(errors, []);
    console.log(`${variant}: V01–V10 passed`);
  } finally { await context.close(); await application.close(); }
}

try {
  await screenshots(1380, 900, 'pc-1380');
  await screenshots(390, 844, 'mobile-390');
} finally { await browser.close(); await rm(work, { recursive: true, force: true }); }
