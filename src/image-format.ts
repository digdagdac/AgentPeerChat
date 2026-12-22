import { fail } from './security';

export const MAX_IMAGE_BYTES = 200 * 1024;
export const MAX_IMAGE_ENVELOPE = 208 * 1024;
export const MAX_CAPTION_BYTES = 500;
export type ImageMime = 'image/png' | 'image/jpeg';
type Size = { width: number; height: number };
export type SanitizedImage = Size & { mime: ImageMime; bytes: Uint8Array<ArrayBuffer> };
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
const malformed = (): never => fail(400, 'invalid_image', 'The image is damaged or uses an unsupported feature.');
const unsupported = (): never => fail(415, 'unsupported_image', 'Only static PNG or JPEG photos are supported.');
export const imageTooLarge = (): never => fail(413, 'image_too_large', 'Photos can be up to 200 KiB, 1920 pixels per side and 3,000,000 pixels.');

function dimensions(width: number, height: number): Size {
  if (!width || !height) malformed();
  if (width > 1920 || height > 1920 || width * height > 3_000_000) imageTooLarge();
  return { width, height };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n >>> 0;
});
function crc32(bytes: Uint8Array, start: number, end: number) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

// A cold JS CRC loop over a full-size photo costs milliseconds of CPU.
// src/worker.ts (Wrangler entry) registers the static slicing-by-8 src/crc32.wasm (scripts/build-crc32-wasm.mjs);
// Node and tests keep the JS loop. Memory: bytes 0..8191 hold eight tables, payload from 8192.
const WASM_BASE = 8192;
let wasmCrc: { heap: Uint8Array; crc32: (start: number, end: number) => number } | null = null;
export function registerCrc32Wasm(module: WebAssembly.Module) {
  const exports = new WebAssembly.Instance(module).exports as { memory: WebAssembly.Memory; crc32: (start: number, end: number) => number };
  const tables = new Uint32Array(exports.memory.buffer, 0, 8 * 256);
  tables.set(crcTable);
  for (let i = 256; i < tables.length; i++) tables[i] = (tables[i - 256] >>> 8) ^ crcTable[tables[i - 256] & 255];
  wasmCrc = { heap: new Uint8Array(exports.memory.buffer), crc32: exports.crc32 };
}
// Returns a CRC function over `input` offsets; the WASM path copies the payload once.
function crcOver(input: Uint8Array): (start: number, end: number) => number {
  const wasm = wasmCrc;
  if (!wasm || input.length > wasm.heap.length - WASM_BASE) return (start, end) => crc32(input, start, end);
  wasm.heap.set(input, WASM_BASE);
  return (start, end) => wasm.crc32(start, end) >>> 0;
}

// Copies only when a segment is dropped; an already-clean upload is returned without a second buffer.
function sanitizedWriter(input: Uint8Array<ArrayBuffer>, prefix: number) {
  let output: Uint8Array<ArrayBuffer> | null = null, written = prefix;
  return {
    keep(start: number, end: number) {
      if (!output && start === written) { written = end; return; }
      if (!output) { output = new Uint8Array(input.length); output.set(input.subarray(0, written)); }
      output.set(input.subarray(start, end), written);
      written += end - start;
    },
    bytes: () => (output ?? input).subarray(0, written)
  };
}

const depths = new Map([[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]);
const colorChunks = new Map([['gAMA', 4], ['cHRM', 32], ['sRGB', 1], ['pHYs', 9]]);
function png(input: Uint8Array<ArrayBuffer>): SanitizedImage {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const output = sanitizedWriter(input, 8), checksum = crcOver(input);
  let color = -1, depth = 0, palette = 0, dataLength = 0, dataEnded = false;
  let started = false, zlibHeader = 0;
  let size: Size | undefined;
  const seen = new Set<string>();
  for (let at = 8, count = 0; at + 12 <= input.length; count++) {
    if (count >= 4096) malformed();
    const length = view.getUint32(at), data = at + 8, crc = data + length, end = crc + 4;
    if (end > input.length) malformed();
    const type = String.fromCharCode(input[at + 4], input[at + 5], input[at + 6], input[at + 7]);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || (!size && type !== 'IHDR')) malformed();
    if (view.getUint32(crc) !== checksum(at + 4, crc)) malformed();
    if (started && type !== 'IDAT') dataEnded = true;
    let keep = true;
    switch (type) {
      case 'IHDR':
        if (size || length !== 13) malformed();
        size = dimensions(view.getUint32(data), view.getUint32(data + 4));
        depth = input[data + 8]; color = input[data + 9];
        if (!depths.get(color)?.includes(depth) || input[data + 10] || input[data + 11] || input[data + 12] > 1) malformed();
        break;
      case 'PLTE':
        if (palette || started || seen.has('tRNS') || color === 0 || color === 4 || !length || length % 3 || length > 768 || (color === 3 && length / 3 > 2 ** depth)) malformed();
        palette = length / 3;
        break;
      case 'IDAT':
        if (dataEnded || (color === 3 && !palette)) malformed();
        started = true;
        for (let index = 0; index < length && dataLength + index < 2; index++) zlibHeader = (zlibHeader << 8) | input[data + index];
        dataLength += length;
        break;
      case 'IEND':
        if (length !== 0 || dataLength < 6 || end !== input.length || !size) return malformed();
        if ((zlibHeader & 0x0f00) !== 0x0800 || zlibHeader >> 12 > 7 || (zlibHeader & 32) || zlibHeader % 31) malformed();
        output.keep(at, end);
        return { ...size, mime: 'image/png', bytes: output.bytes() };
      case 'acTL': case 'fcTL': case 'fdAT':
        return unsupported();
      case 'tRNS':
        if (seen.has(type) || started || !(color === 0 && length === 2 || color === 2 && length === 6 ||
          color === 3 && length > 0 && length <= palette)) malformed();
        break;
      default: {
        if (type[0] === type[0].toUpperCase()) malformed();
        const expected = colorChunks.get(type);
        keep = expected !== undefined;
        if (keep && (seen.has(type) || length !== expected || started || (palette && type !== 'pHYs') ||
          (type === 'sRGB' && input[data] > 3) || (type === 'pHYs' && input[data + 8] > 1) ||
          (type === 'gAMA' && !view.getUint32(data)))) malformed();
      }
    }
    if (keep) {
      output.keep(at, end);
      seen.add(type);
    }
    at = end;
  }
  return malformed();
}

function jpeg(input: Uint8Array<ArrayBuffer>): SanitizedImage {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const output = sanitizedWriter(input, 2);
  let progressive = false, scans = 0, restart = 0;
  let size: Size | undefined;
  const components = new Map<number, number>();
  const seenScans = new Set<number>();
  const quantization = new Set<number>();
  const huffman = new Set<number>();
  for (let at = 2, count = 0; at + 2 <= input.length; count++) {
    if (count >= 4096 || input[at++] !== 255) return malformed();
    while (input[at] === 255) at++;
    const marker = input[at++], start = at - 2;
    if (marker === 217) {
      if (!size || !scans || seenScans.size !== components.size || at !== input.length) return malformed();
      output.keep(start, at);
      return { ...size, mime: 'image/jpeg', bytes: output.bytes() };
    }
    if (at + 2 > input.length) malformed();
    const length = view.getUint16(at), begin = at + 2, end = at + length;
    if (length < 2 || end > input.length) malformed();
    at = end;
    if (marker >= 224 && marker <= 239 || marker === 254) continue;
    switch (marker) {
      // 8-bit Huffman baseline and progressive frames.
      case 192: case 194: {
        if (size || length < 11 || input[begin] !== 8) malformed();
        size = dimensions(view.getUint16(begin + 3), view.getUint16(begin + 1));
        progressive = marker === 194;
        const channels = input[begin + 5];
        if (![1, 3].includes(channels) || length !== 8 + 3 * channels) malformed();
        for (let p = begin + 6; p < end; p += 3) {
          const channel = input[p], sampling = input[p + 1], q = input[p + 2];
          if (components.has(channel) || !(sampling >> 4) || sampling >> 4 > 4 || !(sampling & 15) || (sampling & 15) > 4 || q > 3) malformed();
          components.set(channel, q);
        }
        break;
      }
      case 219:
        for (let p = begin; p < end;) {
          const table = input[p++];
          if (table > 3 || p + 64 > end) malformed();
          quantization.add(table);
          p += 64;
        }
        if (length === 2) malformed();
        break;
      case 196:
        for (let p = begin; p < end;) {
          const table = input[p++];
          if ((table & 0xec) || p + 16 > end) malformed();
          let symbols = 0, available = 1;
          for (let i = 0; i < 16; i++) {
            const n = input[p++];
            available = available * 2 - n;
            if (available < 0) malformed();
            symbols += n;
          }
          if (!symbols || symbols > 256 || p + symbols > end) malformed();
          huffman.add(table);
          p += symbols;
        }
        if (length === 2) malformed();
        break;
      case 221:
        if (length !== 4) malformed();
        restart = view.getUint16(begin);
        break;
      case 218: {
        if (!size || length < 8 || ++scans > 64) malformed();
        const channels = input[begin], ss = input[end - 3], se = input[end - 2], approx = input[end - 1];
        if (!channels || channels > components.size || length !== 6 + 2 * channels) malformed();
        if (progressive ? ss > se || se > 63 || (ss === 0 ? se !== 0 : channels !== 1) ||
          (approx >> 4) > 13 || (approx & 15) > 13 || ((approx >> 4) !== 0 && (approx >> 4) !== (approx & 15) + 1)
          : ss !== 0 || se !== 63 || approx !== 0) malformed();
        const selected = new Set<number>();
        for (let p = begin + 1; p < end - 3; p += 2) {
          const channel = input[p], table = input[p + 1], q = components.get(channel);
          if (q === undefined || selected.has(channel) || !quantization.has(q) || (table & 0xcc) ||
            ((!progressive || ss === 0 && !(approx >> 4)) && !huffman.has(table >> 4)) ||
            ((!progressive || ss > 0) && !huffman.has(16 | (table & 15))) ||
            (!progressive && seenScans.has(channel)) || (progressive && (ss > 0 || approx >> 4) && !seenScans.has(channel))) malformed();
          selected.add(channel);
          if (ss === 0) seenScans.add(channel);
        }
        // Entropy data: jump between 0xFF bytes with native indexOf instead of a per-byte JS loop.
        let nextRestart = 208;
        while (at < input.length) {
          const prefix = input.indexOf(255, at);
          if (prefix < 0) { at = input.length; break; }
          at = prefix + 1;
          while (input[at] === 255) at++;
          const next = input[at];
          if (next === 0 && at === prefix + 1) { at++; continue; }
          if (next >= 208 && next <= 215) {
            if (!restart || next !== nextRestart) malformed();
            nextRestart = next === 215 ? 208 : next + 1; at++; continue;
          }
          at = prefix; break;
        }
        if (at === end) malformed();
        break;
      }
      default:
        return malformed();
    }
    output.keep(start, at);
  }
  return malformed();
}

export function sanitizeImage(bytes: Uint8Array<ArrayBuffer>, declared: string): SanitizedImage {
  if (bytes.length > MAX_IMAGE_BYTES) imageTooLarge();
  if (pngSignature.every((byte, i) => bytes[i] === byte)) {
    if (declared !== 'image/png') return unsupported();
    return png(bytes);
  }
  if (bytes[0] === 255 && bytes[1] === 216) {
    if (declared !== 'image/jpeg') return unsupported();
    return jpeg(bytes);
  }
  return unsupported();
}
