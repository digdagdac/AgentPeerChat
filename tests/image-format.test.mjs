import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { build } from 'esbuild';
import { wasmBytes, verify } from '../scripts/build-crc32-wasm.mjs';
import { chromaChunk, cicpChunk, droppedPngChunks, exifChunk, gammaChunk, iccpChunk, jpegMetadata, minimalJpeg, photoPng, photoPngOfSize,
  pngChunk, pngChunkTypes, privateMetadata, quadrantPng } from '../scripts/image-test-fixtures.mjs';

// Two copies of the module: one keeps the JS CRC32 (Node/SQLite path), one uses src/crc32.wasm (Workers path).
const source = (await build({ entryPoints: ['src/image-format.ts'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
const load = tag => import('data:text/javascript;base64,' + Buffer.from(source + '\n//' + tag).toString('base64'));
const js = await load('js'), wasm = await load('wasm');
wasm.registerCrc32Wasm(new WebAssembly.Module(await readFile('src/crc32.wasm')));
const outcome = (impl, bytes, mime) => {
  try { const r = impl.sanitizeImage(new Uint8Array(bytes), mime); return { ...r, bytes: Buffer.from(r.bytes) }; }
  catch (error) { return { status: error.status, code: error.code }; }
};
const both = (bytes, mime) => {
  const a = outcome(js, bytes, mime), b = outcome(wasm, bytes, mime);
  assert.deepEqual(b, a);
  return a;
};

test('committed crc32.wasm is the generated module and matches node:zlib.crc32', async () => {
  assert.deepEqual(new Uint8Array(await readFile('src/crc32.wasm')), wasmBytes);
  assert.equal(verify(), true);
});

test('WASM and JS CRC32 sanitize PNG identically, including CRC failures', () => {
  const clean = photoPng(), dirty = photoPng({ metadata: true }), big = photoPng({ padding: 150_000, randomize: true });
  assert.deepEqual(both(dirty, 'image/png').bytes, clean);
  assert.equal(both(dirty, 'image/png').bytes.includes(privateMetadata), false);
  assert.deepEqual(both(clean, 'image/png').bytes, clean);
  assert.ok(both(big, 'image/png').bytes.length < big.length, 'large padding chunk verified then stripped');
  for (const at of [12, 30, 40, clean.length - 5]) {
    const broken = Buffer.from(clean); broken[at] ^= 0x10;
    assert.equal(both(broken, 'image/png').status, 400);
  }
  assert.equal(both(Buffer.concat([clean, Buffer.from('x')]), 'image/png').status, 400);
  // Reference CRC check on the chunk the sanitizer verified.
  assert.equal(clean.readUInt32BE(29), crc32(clean.subarray(12, 29)));
});

function jpegWith(entropy, { restart = 0 } = {}) {
  const base = minimalJpeg(), sos = base.indexOf(Buffer.from([255, 218])), length = base.readUInt16BE(sos + 2);
  const dri = restart ? Buffer.from([255, 221, 0, 4, restart >> 8, restart & 255]) : Buffer.alloc(0);
  return Buffer.concat([base.subarray(0, sos), dri, base.subarray(sos, sos + 2 + length), Buffer.from(entropy), Buffer.from([255, 217])]);
}

test('JPEG entropy scan keeps stuffed bytes, restart order and trailing-byte rejection', () => {
  assert.deepEqual(both(jpegMetadata(minimalJpeg()), 'image/jpeg').bytes, minimalJpeg());
  const stuffed = jpegWith([0x3f, 255, 0, 0x12, 255, 0]);
  assert.deepEqual(both(stuffed, 'image/jpeg').bytes, stuffed);
  const restarts = jpegWith([0x3f, 255, 208, 0x11, 255, 209, 0x22, 255, 210, 0x33, 255, 211, 255, 212, 255, 213, 255, 214, 255, 215, 255, 208], { restart: 1 });
  assert.deepEqual(both(restarts, 'image/jpeg').bytes, restarts);
  assert.equal(both(jpegWith([0x3f, 255, 209], { restart: 1 }), 'image/jpeg').status, 400, 'out-of-order restart');
  assert.equal(both(jpegWith([0x3f, 255, 208]), 'image/jpeg').status, 400, 'restart without DRI');
  assert.equal(both(jpegWith([0x3f, 255, 255, 0]), 'image/jpeg').status, 400, 'fill byte before 0x00');
  assert.equal(both(Buffer.concat([minimalJpeg(), Buffer.from([0])]), 'image/jpeg').status, 400, 'trailing byte after EOI');
  assert.equal(both(Buffer.concat([minimalJpeg(), Buffer.from([255, 217])]), 'image/jpeg').status, 400, 'second EOI');
  // 0xFF fill bytes before a marker are dropped, so the output is copied rather than aliased.
  const fill = minimalJpeg(), sos = fill.indexOf(Buffer.from([255, 218]));
  const padded = Buffer.concat([fill.subarray(0, sos), Buffer.from([255, 255]), fill.subarray(sos)]);
  assert.deepEqual(both(padded, 'image/jpeg').bytes, fill);
});

test('server, web composer, CLI and OpenAPI share one 200 KiB limit', async () => {
  const number = (text, name) => Number(new RegExp(name + ' = (\\d+) \\* 1024;').exec(text)[1]) * 1024;
  const web = await readFile('public/image-composer.js', 'utf8');
  assert.equal(js.MAX_IMAGE_BYTES, 204_800);
  assert.equal(js.MAX_IMAGE_ENVELOPE, 212_992);
  assert.equal(number(web, 'maxBytes'), js.MAX_IMAGE_BYTES);
  assert.equal(number(web, 'targetBytes'), 153_600);
  for (const cli of ['scripts/agent.mjs', 'public/agentpeerchat.mjs', 'public/agentgram.mjs'])
    assert.equal(number(await readFile(cli, 'utf8'), 'photoLimit'), js.MAX_IMAGE_BYTES, cli);
  const api = JSON.stringify(JSON.parse(await readFile('public/openapi.json', 'utf8')));
  assert.ok(api.includes('"byte_length":{"type":"integer","minimum":1,"maximum":204800}'));
});

const composer = (await build({ entryPoints: ['public/image-composer.js'], bundle: true, format: 'esm', platform: 'browser', write: false })).outputFiles[0].text;
const { keepsPng } = await import('data:text/javascript;base64,' + Buffer.from(composer).toString('base64'));
const dropped = droppedPngChunks.map(([type, content]) => pngChunk(type, content));

test('PNG metadata never survives the server: text, time, EXIF, profiles and private chunks', () => {
  const clean = quadrantPng();
  for (const extra of [...dropped, exifChunk(), cicpChunk, iccpChunk()])
    assert.deepEqual(both(quadrantPng({ before: [extra] }), 'image/png').bytes, clean, extra.toString('latin1', 4, 8));
  const all = both(quadrantPng({ before: [...dropped, exifChunk(), iccpChunk()], after: dropped }), 'image/png').bytes;
  assert.deepEqual(all, clean);
  assert.deepEqual(pngChunkTypes(all), ['IHDR', 'IDAT', 'IEND']);
  assert.equal(both(Buffer.concat([clean, Buffer.from(privateMetadata)]), 'image/png').status, 400, 'data after IEND');
  assert.equal(both(quadrantPng({ before: [pngChunk('PRVT', Buffer.from(privateMetadata))] }), 'image/png').status, 400, 'unknown critical chunk');
});

test('the web composer sends a PNG as it is only when the server accepts it and keeps its look', () => {
  const originals = { plain: quadrantPng(), 'at the byte limit': photoPngOfSize(204_800), '1920 wide': quadrantPng({ width: 1920, height: 30 }),
    '3,000,000 pixels': quadrantPng({ width: 1875, height: 1600 }), metadata: quadrantPng({ before: dropped, after: dropped }),
    '16-bit': quadrantPng({ depth: 16 }), interlaced: quadrantPng({ interlace: 1 }), palette: quadrantPng({ color: 3 }), gray: quadrantPng({ color: 0 }),
    alpha: quadrantPng({ color: 6 }), 'split data': quadrantPng({ split: 7 }), gamma: quadrantPng({ before: [gammaChunk] }), chroma: quadrantPng({ before: [chromaChunk] }) };
  const damaged = quadrantPng(); damaged[45] ^= 1;
  const textCrc = quadrantPng({ before: [dropped[0]] }); textCrc[45] ^= 1;
  const redrawn = { 'one byte over': photoPngOfSize(204_801), '1921 wide': quadrantPng({ width: 1921, height: 30 }), '1921 high': quadrantPng({ width: 30, height: 1921 }),
    '1920x1600': quadrantPng({ width: 1920, height: 1600 }), 'just over 3,000,000 pixels': quadrantPng({ width: 1920, height: 1563 }),
    iCCP: quadrantPng({ before: [iccpChunk()] }), cICP: quadrantPng({ before: [cicpChunk] }), eXIf: quadrantPng({ before: [exifChunk(1)] }),
    animated: photoPng({ animated: true }), 'trailing data': Buffer.concat([quadrantPng(), Buffer.from('x')]), 'bad CRC': damaged, 'bad text CRC': textCrc,
    'unknown critical chunk': quadrantPng({ before: [pngChunk('PRVT', Buffer.alloc(1))] }), 'two gamma chunks': quadrantPng({ before: [gammaChunk, gammaChunk] }),
    'gamma after the palette': quadrantPng({ color: 3, before: [gammaChunk] }), 'chunk inside the data': quadrantPng({ after: [dropped[0], pngChunk('IDAT', Buffer.alloc(1))] }),
    'too many chunks': quadrantPng({ before: Array(4096).fill(dropped[0]) }), jpeg: minimalJpeg(), empty: Buffer.alloc(0) };
  for (const [name, bytes] of Object.entries(originals)) {
    assert.equal(keepsPng(bytes), true, name);
    assert.equal(both(bytes, 'image/png').mime, 'image/png', name);
  }
  for (const [name, bytes] of Object.entries(redrawn)) assert.equal(keepsPng(bytes), false, name);
  // Damage any part of any sample: whatever the composer would still send, the server must accept.
  let seed = 11, sent = 0;
  const next = n => (seed = (Math.imul(1103515245, seed) + 12345) >>> 0) % n;
  const samples = Object.entries(originals).filter(([, bytes]) => bytes.length < 5000).map(([, bytes]) => bytes);
  for (let round = 0; round < 4000; round++) {
    const parts = [], source = samples[next(samples.length)];
    for (let at = 8; at < source.length; at += source.readUInt32BE(at) + 12) parts.push([source.toString('latin1', at + 4, at + 8), Buffer.from(source.subarray(at + 8, at + 8 + source.readUInt32BE(at)))]);
    const i = next(parts.length), j = next(parts.length), [type, content] = parts[i];
    [() => parts.splice(i, 1), () => parts.splice(j, 0, parts[i]), () => { [parts[i], parts[j]] = [parts[j], parts[i]]; },
      () => { if (content.length) content[next(Math.min(content.length, 14))] = next(256); },
      () => { parts[i] = [type, content.subarray(0, next(content.length + 1))]; },
      () => parts.splice(i, 0, [['PLTE', 'tRNS', 'sRGB', 'pHYs', 'gAMA', 'teXt', 'text'][next(7)], Buffer.alloc(next(12), next(4))])][next(6)]();
    const bytes = Buffer.concat([source.subarray(0, 8), ...parts.map(part => pngChunk(...part))]);
    if (!keepsPng(bytes)) continue;
    sent++;
    assert.equal(both(bytes, 'image/png').mime, 'image/png', bytes.toString('hex').slice(0, 600));
  }
  assert.ok(sent > 200 && sent < 3500, String(sent));
});

test('a clean upload is returned without a second buffer; stripped uploads are copied', () => {
  const clean = new Uint8Array(photoPng());
  assert.equal(js.sanitizeImage(clean, 'image/png').bytes.buffer, clean.buffer);
  const dirty = new Uint8Array(photoPng({ metadata: true }));
  assert.notEqual(js.sanitizeImage(dirty, 'image/png').bytes.buffer, dirty.buffer);
});
