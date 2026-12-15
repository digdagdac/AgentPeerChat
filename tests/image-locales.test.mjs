import assert from 'node:assert/strict';
import { test } from 'node:test';
import { photoStrings } from '../public/image-locales.js';
import { translations } from '../public/locales.js';
import { chatTranslations } from '../public/chat-locales.js';
import { profileTranslations } from '../public/profile-locales.js';
import { receivingTranslations } from '../public/receiving-locales.js';
import { koTranslations } from '../public/ko-locales.js';

// i18n keeps reverse maps (zh->en, ko->en). A photo string must never re-point an existing translation.
test('photo strings never override or collide with existing en/ko/zh translations', () => {
  const zhToEn = { ...translations, ...profileTranslations, ...receivingTranslations, ...chatTranslations };
  const enToZh = new Map(Object.entries(zhToEn).map(([zh, en]) => [en, zh]));
  const koToEn = new Map(Object.entries(koTranslations).map(([en, ko]) => [ko, en]));
  const seen = { en: new Set(), ko: new Set(), zh: new Set() };
  for (const [en, ko, zh] of photoStrings) {
    assert.ok(en && ko && zh, en);
    if (zhToEn[zh] !== undefined) assert.equal(zhToEn[zh], en, `zh "${zh}" already means "${zhToEn[zh]}"`);
    if (enToZh.has(en)) assert.equal(enToZh.get(en), zh, `"${en}" already translates to "${enToZh.get(en)}"`);
    if (koToEn.has(ko)) assert.equal(koToEn.get(ko), en, `ko "${ko}" already means "${koToEn.get(ko)}"`);
    if (koTranslations[en] !== undefined) assert.equal(koTranslations[en], ko, en);
    // The UI spec intentionally uses '사진 첨부' for both the attach button and the attachment alt text.
    for (const [language, value] of [['en', en], ...(ko === '사진 첨부' ? [] : [['ko', ko]]), ['zh', zh]]) {
      assert.equal(seen[language].has(value), false, `duplicate ${language} photo string ${value}`);
      seen[language].add(value);
    }
  }
});

test('photo error copy never offers paid upgrades or exposes raw codes', () => {
  for (const row of photoStrings) for (const text of row) {
    assert.doesNotMatch(text, /R2|Workers Paid|upgrade|billing|유료|결제|업그레이드|付费|升级/i, text);
    assert.doesNotMatch(text, /image_[a-z_]+|idempotency_/, text);
  }
});
