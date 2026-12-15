// Local timing of the Worker-side photo validation for worst-case allowed inputs.
// This is NOT evidence for the deployed Workers Free CPU limit; measure that on an isolated Free Worker.
import { build } from 'esbuild';
import { performance } from 'node:perf_hooks';
import { photoPng, minimalJpeg } from './image-test-fixtures.mjs';

const source = (await build({ entryPoints: ['src/image-format.ts'], bundle: true, format: 'esm', platform: 'neutral', write: false })).outputFiles[0].text;
const { sanitizeImage, MAX_IMAGE_BYTES } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));

function largeJpeg(target) {
  const base = minimalJpeg();
  const scanStart = base.length - 3; // entropy byte + EOI
  const header = Buffer.from(base.subarray(0, scanStart));
  header.writeUInt16BE(1562, 76); // SOF0 height (SOI 2 + DQT 69 + marker/length 4 + precision 1)
  header.writeUInt16BE(1920, 78); // SOF0 width
  let seed = 7;
  const entropy = Buffer.alloc(target - header.length - 2);
  for (let i = 0; i < entropy.length; i++) { seed = (Math.imul(1103515245, seed) + 12345) | 0; entropy[i] = (seed >>> 16) & 0xfe; }
  return Buffer.concat([header, entropy, Buffer.from([255, 217])]);
}

const png = photoPng({ width: 400, height: 420, randomize: true, metadata: true });
const jpeg = largeJpeg(MAX_IMAGE_BYTES);
const results = {};
for (const [name, bytes, mime] of [['png', png, 'image/png'], ['jpeg', jpeg, 'image/jpeg']]) {
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(name + ' fixture exceeds the limit');
  sanitizeImage(bytes, mime);
  const samples = [];
  for (let i = 0; i < 200; i++) {
    const started = performance.now();
    const clean = sanitizeImage(bytes, mime);
    await crypto.subtle.digest('SHA-256', clean.bytes);
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  results[name] = { bytes: bytes.length, p50_ms: +samples[100].toFixed(3), p99_ms: +samples[197].toFixed(3), max_ms: +samples[199].toFixed(3) };
}
const memory = process.memoryUsage();
console.log(JSON.stringify({ node: process.version, results, rss_mib: +(memory.rss / 2 ** 20).toFixed(1) }, null, 2));
