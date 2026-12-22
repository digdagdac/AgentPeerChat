import { deflateSync } from 'node:zlib';

const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const privateMetadata = 'synthetic-private-photo-metadata';

export function pngChunk(type, content) {
  const chunk = Buffer.alloc(12 + content.length);
  chunk.writeUInt32BE(content.length);
  chunk.write(type, 4, 'ascii');
  content.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

export function photoPng({ width = 24, height = 12, metadata = false, animated = false, padding = 0, randomize = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const stride = 1 + width * 3;
  const raster = Buffer.alloc(stride * height);
  let pseudo = 407;
  for (let y = 0; y < height; y++) for (let x = 1; x < stride; x++) {
    pseudo = (Math.imul(1664525, pseudo) + 1013904223) | 0;
    raster[y * stride + x] = randomize ? pseudo >>> 24 : ((x > stride / 2 ? 115 : 45) + (y % 29) + x % 3 * 40);
  }
  return Buffer.concat([
    pngHeader, pngChunk('IHDR', header),
    ...(metadata ? [
      pngChunk('eXIf', Buffer.from('EXIF GPS ' + privateMetadata)),
      pngChunk('tEXt', Buffer.from('Comment\0' + privateMetadata)),
      pngChunk('iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0' + privateMetadata))
    ] : []),
    ...(animated ? [pngChunk('acTL', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]))] : []),
    ...(padding ? [pngChunk('paDd', Buffer.alloc(padding))] : []),
    pngChunk('IDAT', deflateSync(raster)), pngChunk('IEND', Buffer.alloc(0))
  ]);
}

// Four solid quadrants, so a test can check colors and orientation. Supports every PNG kind the server takes.
const quadrants = [[200, 40, 40], [40, 200, 40], [40, 40, 200], [200, 200, 40]];
export function quadrantPng({ width = 40, height = 24, color = 2, depth = 8, interlace = 0, before = [], after = [], split = 0 } = {}) {
  const header = Buffer.alloc(13), none = Buffer.alloc(0), wide = depth === 16 ? 2 : 1;
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth; header[9] = color; header[12] = interlace;
  const pixels = quadrants.map(([r, g, b], i) => color === 3 ? [i] : color === 0 ? [r] : color === 4 ? [r, 255] : color === 6 ? [r, g, b, 255] : [r, g, b])
    .map(samples => Buffer.from(samples.flatMap(value => wide === 2 ? [value, value] : [value])));
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  const rows = [];
  for (const [left, top, dx, dy] of passes) for (let y = top; y < height && left < width; y += dy) {
    rows.push(Buffer.from([0]));
    for (let x = left; x < width; x += dx) rows.push(pixels[(y >= height / 2) * 2 + (x >= width / 2)]);
  }
  const data = deflateSync(Buffer.concat(rows)), size = split || data.length, parts = [];
  for (let at = 0; at < data.length; at += size) parts.push(pngChunk('IDAT', data.subarray(at, at + size)));
  return Buffer.concat([pngHeader, pngChunk('IHDR', header),
    ...(color === 3 ? [pngChunk('PLTE', Buffer.from(quadrants.flat())), pngChunk('tRNS', Buffer.from([255, 255]))] : []),
    ...before, ...parts, ...after, pngChunk('IEND', none)]);
}

// Metadata the server drops without changing how a photo looks. Each entry carries recognizable content.
export const droppedPngChunks = [
  ['tEXt', Buffer.from('Author\0' + privateMetadata)],
  ['iTXt', Buffer.from('XML:com.adobe.xmp\0\0\0\0\0' + privateMetadata)],
  ['zTXt', Buffer.concat([Buffer.from('Comment\0\0'), deflateSync(Buffer.from(privateMetadata))])],
  ['tIME', Buffer.from([7, 234, 12, 22, 13, 37, 59])],
  ['bKGD', Buffer.from([0, 11, 0, 22, 0, 33])],
  ['prVt', Buffer.from('private ' + privateMetadata)]
];
export const exifChunk = (orientation = 6) => pngChunk('eXIf', Buffer.concat([
  Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]), Buffer.from('GPS ' + privateMetadata)]));
export const cicpChunk = pngChunk('cICP', Buffer.from([12, 13, 0, 1]));
// A minimal Display P3 ICC profile.
export function iccpChunk() {
  const fixed = (...values) => { const out = Buffer.alloc(values.length * 4); values.forEach((v, i) => out.writeInt32BE(Math.round(v * 65536), i * 4)); return out; };
  const tag = (type, body) => Buffer.concat([Buffer.from(type + '\0\0\0\0', 'latin1'), body]);
  const text = value => { const s = Buffer.from(value, 'utf16le').swap16(), head = Buffer.alloc(20); head.writeUInt32BE(1); head.writeUInt32BE(12, 4); head.write('enUS', 8); head.writeUInt32BE(s.length, 12); head.writeUInt32BE(28, 16); return tag('mluc', Buffer.concat([head, s])); };
  const curve = tag('para', Buffer.concat([Buffer.from([0, 3, 0, 0]), fixed(2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045)]));
  const tags = [['desc', text('Display P3')], ['cprt', text(privateMetadata)], ['wtpt', tag('XYZ ', fixed(0.9642, 1, 0.8249))],
    ['rXYZ', tag('XYZ ', fixed(0.51512, 0.2412, -0.00105))], ['gXYZ', tag('XYZ ', fixed(0.29198, 0.69225, 0.04189))],
    ['bXYZ', tag('XYZ ', fixed(0.1571, 0.06657, 0.78407))], ['rTRC', curve], ['gTRC', curve], ['bTRC', curve]];
  const table = Buffer.alloc(4 + tags.length * 12), bodies = [];
  let at = 128 + table.length;
  table.writeUInt32BE(tags.length);
  tags.forEach(([name, body], i) => {
    const padded = Buffer.concat([body, Buffer.alloc(-body.length & 3)]);
    table.write(name, 4 + i * 12); table.writeUInt32BE(at, 8 + i * 12); table.writeUInt32BE(body.length, 12 + i * 12);
    bodies.push(padded); at += padded.length;
  });
  const head = Buffer.alloc(128);
  head.writeUInt32BE(at); head.writeUInt32BE(0x04000000, 8); head.write('mntrRGB XYZ ', 12); head.write('acsp', 36); fixed(0.9642, 1, 0.8249).copy(head, 68);
  return pngChunk('iCCP', Buffer.concat([Buffer.from('Display P3\0\0'), deflateSync(Buffer.concat([head, table, ...bodies]))]));
}
const uint32s = (...values) => { const out = Buffer.alloc(values.length * 4); values.forEach((v, i) => out.writeUInt32BE(v, i * 4)); return out; };
export const gammaChunk = pngChunk('gAMA', uint32s(100000));
export const chromaChunk = pngChunk('cHRM', uint32s(31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000));

export function pngChunkTypes(bytes) {
  const types = [];
  for (let at = 8; at + 12 <= bytes.length; at += bytes.readUInt32BE(at) + 12) types.push(bytes.toString('latin1', at + 4, at + 8));
  return types;
}

// A decodable PNG of exactly `size` bytes: random pixels in stored deflate blocks, topped up with empty
// blocks (5 bytes) and empty IDAT chunks (12 bytes). The sanitizer strips nothing from it.
export function photoPngOfSize(size) {
  const width = 400, stride = 1 + width * 3, height = Math.floor((size - 200) / stride);
  const raster = Buffer.alloc(stride * height), none = Buffer.alloc(0), blocks = [];
  let pseudo = 407, a = 1, b = 0;
  for (let i = 0; i < raster.length; i++) {
    if (i % stride) raster[i] = (pseudo = (Math.imul(1664525, pseudo) + 1013904223) | 0) >>> 24;
    a = (a + raster[i]) % 65521;
    b = (b + a) % 65521;
  }
  const block = (data, last = 0) => {
    const head = Buffer.from([last, 0, 0, 0, 0]);
    head.writeUInt16LE(data.length, 1);
    head.writeUInt16LE(data.length ^ 0xffff, 3);
    return Buffer.concat([head, data]);
  };
  for (let at = 0; at < raster.length; at += 65535) blocks.push(block(raster.subarray(at, at + 65535)));
  // 57 = signature + IHDR + IDAT and IEND framing; 11 = zlib header, checksum and the final empty block.
  let spare = size - 57 - 11 - raster.length - 5 * blocks.length, chunks = 0;
  for (; spare % 5; spare -= 12) chunks++;
  for (; spare; spare -= 5) blocks.push(block(none));
  const header = Buffer.alloc(13), adler = Buffer.alloc(4);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  adler.writeUInt32BE(b * 65536 + a);
  return Buffer.concat([pngHeader, pngChunk('IHDR', header),
    pngChunk('IDAT', Buffer.concat([Buffer.from([0x78, 1]), ...blocks, block(none, 1), adler])),
    ...Array.from({ length: chunks }, () => pngChunk('IDAT', none)), pngChunk('IEND', none)]);
}

// minimalJpeg() with extra entropy bytes, exactly `size` bytes long. Passes the server's structural checks.
export function jpegOfSize(size) {
  const base = minimalJpeg();
  return Buffer.concat([base.subarray(0, -2), Buffer.alloc(size - base.length, 0x3f), base.subarray(-2)]);
}

// A decodable 8x8 grayscale baseline JPEG: one DC and one AC Huffman code, all blocks mid-gray.
export function minimalJpeg() {
  const segment = (marker, body) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(body.length + 2);
    return Buffer.concat([Buffer.from([255, marker]), length, Buffer.from(body)]);
  };
  const counts = [1, ...Array(15).fill(0)];
  return Buffer.concat([
    Buffer.from([255, 216]),
    segment(219, [0, ...Array(64).fill(1)]),
    segment(192, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]),
    segment(196, [0x00, ...counts, 0, 0x10, ...counts, 0]),
    segment(218, [1, 1, 0x00, 0, 63, 0]),
    Buffer.from([0x3f]),
    Buffer.from([255, 217])
  ]);
}

export function jpegMetadata(bytes) {
  const segment = (marker, text) => {
    const value = Buffer.from(text + privateMetadata);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length + 2);
    return Buffer.concat([Buffer.from([255, marker]), length, value]);
  };
  return Buffer.concat([bytes.subarray(0, 2), segment(225, 'Exif\0\0GPS\0'),
    segment(225, 'http://ns.adobe.com/xap/1.0/\0'), segment(237, 'Photoshop 3.0\0IPTC'), segment(254, 'Comment'), bytes.subarray(2)]);
}
