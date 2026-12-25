import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { LAYOUT, usesOlderLayout } from '../public/update-guard.js';
import { ONE_COLUMN } from '../public/pwa.js';

const sheet = (path, text) => ({ href: 'https://app.test' + path, get cssRules() { return text.split('}').map(cssText => ({ cssText })); } });

test('a style sheet from before the one-column layout is recognised and the current one is left alone', async () => {
  const current = await readFile('public/workroom.css', 'utf8'), others = sheet('/style.css', '.message-list{flex:1}');
  assert.equal(usesOlderLayout([others, sheet('/workroom.css', current)]), false);
  assert.equal(usesOlderLayout([others, sheet('/workroom.css', '.workroom-tabs{display:flex}')]), true);
  // A sheet that did not arrive at all has no rules to read.
  assert.equal(usesOlderLayout([others]), true);
  assert.equal(usesOlderLayout([{ href: 'https://app.test/workroom.css', get cssRules() { throw new Error('not loaded'); } }]), true);
});

test('the fallback uses the same windows as the app and only touches an open room', () => {
  assert.ok(LAYOUT.includes(`@media ${ONE_COLUMN} {`));
  for (const line of LAYOUT.trim().split('\n').filter(line => line.includes('{') && !line.startsWith('@media'))) assert.match(line.trim(), /^(body\.low-window|#conversations\.chat-open)/);
});

test('any one of app.js, workroom.js and pwa.js brings the fallback, and the current app.js keeps the end of the chat itself', async () => {
  for (const file of ['app.js', 'workroom.js', 'pwa.js']) assert.match(await readFile('public/' + file, 'utf8'), /^void import\('\.\/update-guard\.js'\)\.catch\(\(\)=>\{\}\);/m, file);
  assert.match(await readFile('public/app.js', 'utf8'), /dataset\.keepsLatest = ''/);
  const [one, other] = await Promise.all(['pwa.js', 'workroom.js'].map(async file => /^setTimeout\(\(\)=>\{\r?\n const list=[^]*?^\}\);/m.exec(await readFile('public/' + file, 'utf8'))?.[0]));
  assert.ok(one); assert.equal(one, other);
  assert.ok((await readFile('public/pwa-assets.js', 'utf8')).includes('"/update-guard.js"'));
});