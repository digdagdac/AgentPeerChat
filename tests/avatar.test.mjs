import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const built = await build({
  entryPoints: ['src/avatar.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
const { avatarValue } = await import(
  'data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64')
);

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff]);
const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const image = (type, bytes) => 'data:image/' + type + ';base64,' + bytes.toString('base64');

function rejectsAvatar(value) {
  assert.throws(() => avatarValue(value), { status: 400, code: 'invalid_avatar' });
}

test('empty avatars clear the current avatar', () => {
  assert.equal(avatarValue(null), null);
  assert.equal(avatarValue(''), null);
});

test('only known avatar presets are accepted', () => {
  for (const value of ['preset:dots', 'preset:grok', 'preset:muse']) {
    assert.equal(avatarValue(value), value);
  }
  rejectsAvatar('preset:other');
});

test('numbers and objects are rejected', () => {
  rejectsAvatar(42);
  rejectsAvatar({});
});

// These fixtures contain only the signature bytes checked by avatarValue.
for (const [type, bytes] of Object.entries({ png, jpeg, webp })) {
  test('accepts a ' + type + ' data URL with matching signature bytes', () => {
    const value = image(type, bytes);
    assert.equal(avatarValue(value), value);
  });
}

test('rejects image bytes that do not match the declared media type', () => {
  rejectsAvatar(image('png', jpeg));
});

test('rejects unsupported media types and invalid base64', () => {
  rejectsAvatar(image('gif', Buffer.from('GIF89a')));
  rejectsAvatar('data:image/png;base64,%w0KGgo=');
});

function pngOfSize(size) {
  const bytes = Buffer.alloc(size);
  png.copy(bytes);
  return image('png', bytes);
}

test('rejects a data URL longer than 61,000 characters', () => {
  const value = pngOfSize(46_000);
  assert.ok(value.length > 61_000);
  rejectsAvatar(value);
});

test('caps decoded payloads at 45,000 bytes even below the URL limit', () => {
  const atLimit = pngOfSize(45_000);
  assert.equal(avatarValue(atLimit), atLimit);
  const overLimit = pngOfSize(45_001);
  assert.ok(overLimit.length < 61_000);
  rejectsAvatar(overLimit);
});
