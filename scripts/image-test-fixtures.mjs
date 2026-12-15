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
