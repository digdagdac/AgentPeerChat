import { fail } from './security';
import type { Env } from './types';

// Images are bounded independently of the 64 KiB normal message envelope. Use
// canonical base64 text for both D1 and node:sqlite, outside the paged message rows.
const maxBytes = 672 * 1024;
const invalid = (): never => fail(400, 'invalid_image', 'Use a static PNG or JPEG up to 2560 pixels on each side.');
const uint16 = (s: string, i: number) => s.charCodeAt(i) * 256 + s.charCodeAt(i + 1);
const uint32 = (s: string, i: number) => uint16(s, i) * 65536 + uint16(s, i + 2);

// Check PNG chunk integrity without inflating user-controlled compressed data.
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});
function chunkCrc(data: string, start: number, end: number) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ data.charCodeAt(i)) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

function dimensions(data: string, png: boolean) {
  if (png) {
    if (!data.startsWith('\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') || !data.endsWith('\x00\x00\x00\x00IEND\xaeB\x60\x82')) return invalid();
    let pixels = false;
    for (let i = 8; i + 12 <= data.length; ) {
      const size = uint32(data, i), type = data.slice(i + 4, i + 8);
      if (i + 12 + size > data.length || type === 'acTL' || (i !== 8 && type === 'IHDR')) return invalid();
      if (chunkCrc(data, i + 4, i + 8 + size) !== uint32(data, i + 8 + size)) return invalid();
      if (type === 'IDAT' && size) pixels = true;
      if (type === 'IEND') {
        if (!pixels || size !== 0 || i + 12 !== data.length) return invalid();
        return [uint32(data, 16), uint32(data, 20)];
      }
      i += 12 + size;
    }
    return invalid();
  }
  if (!data.startsWith('\xff\xd8') || !data.endsWith('\xff\xd9')) return invalid();
  let width = 0, height = 0;
  for (let i = 2; i + 4 <= data.length; ) {
    if (data.charCodeAt(i++) !== 0xff) return invalid();
    while (data.charCodeAt(i) === 0xff) i++;
    const marker = data.charCodeAt(i++), size = uint16(data, i);
    if (!(size >= 2 && i + size < data.length - 2)) return invalid();
    if (marker === 0xda) { // start of scan
      if (size < 8 || size !== 6 + 2 * data.charCodeAt(i + 2)) return invalid();
      return [width, height];
    }
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size < 11 || width || size !== 8 + 3 * data.charCodeAt(i + 7)) return invalid();
      height = uint16(data, i + 3); width = uint16(data, i + 5);
    }
    i += size;
  }
  return invalid();
}

export function parseImage(value: unknown, caption: unknown = '') {
  if (typeof caption !== 'string' || new TextEncoder().encode(caption).length > 16384)
    fail(400, 'invalid_content', 'Caption must fit in 16 KiB.');
  if (typeof value !== 'string') return invalid();
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return invalid();
  const [, type, base64] = match;
  if (base64.length > maxBytes * 4 / 3) fail(413, 'image_too_large', 'Image exceeds 672 KiB.');
  let data: string;
  try { data = atob(base64); } catch { return invalid(); }
  if (btoa(data) !== base64) return invalid();
  const [width, height] = dimensions(data, type === 'png');
  if (!(width > 0 && height > 0 && width <= 2560 && height <= 2560)) return invalid();
  const mime_type = 'image/' + type;
  return {
    storage: { base64, mime_type },
    metadata: { name: type === 'png' ? 'image.png' : 'image.jpg', mime_type, size: data.length, width, height, caption }
  };
}

// Caller has already verified the viewer against the parent message's thread.
export async function imageResponse(env: Env, messageId: string) {
  const file = await env.DB.prepare('SELECT mime_type, base64 FROM message_images WHERE message_id = ?')
    .bind(messageId).first<{ mime_type: string; base64: string }>();
  if (!file) fail(404, 'not_found', 'Image not found.');
  const raw = atob(file.base64), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Response(bytes, { headers: {
    'Content-Type': file.mime_type, 'Cache-Control': 'private, no-store',
    'Cross-Origin-Resource-Policy': 'same-origin'
  } });
}
