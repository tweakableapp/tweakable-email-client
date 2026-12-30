// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the values written the interface language's way (format.ts).
//==============================================================================

import { describe, expect, it } from 'vitest';
import { formatSize, joinedList, listText } from './format';
import { translate } from './i18n';

/**
 * A translator in `lang`.
 */
const inLang = (lang: string) => ({
  t: (en: string, fr: string, de: string, es: string, ja: string) =>
    translate(lang, en, fr, de, es, ja),
});

describe('joinedList / listText', () => {
  it('joins with a comma, and with 、 in Japanese', () => {
    expect(joinedList(['a@x', 'b@y'])).toEqual({ comma: 'a@x, b@y', ja: 'a@x、b@y' });
    expect(listText(inLang('fr'), ['a@x', 'b@y'])).toBe('a@x, b@y');
    expect(listText(inLang('ja'), ['a@x', 'b@y'])).toBe('a@x、b@y');
  });
});

describe('formatSize', () => {
  it('writes bytes, then KB / MB with one decimal below 10', () => {
    expect(formatSize(inLang('en'), 512)).toBe('512 B');
    expect(formatSize(inLang('en'), 2560)).toBe('2.5 KB');
    expect(formatSize(inLang('en'), 34 * 1024)).toBe('34 KB');
    expect(formatSize(inLang('en'), 12 * 1024 * 1024)).toBe('12 MB');
  });

  it("follows the language's decimal mark and units", () => {
    expect(formatSize(inLang('fr'), 512)).toBe('512 o');
    expect(formatSize(inLang('fr'), 2560)).toBe('2,5 Ko');
    expect(formatSize(inLang('de'), 2.5 * 1024 * 1024)).toBe('2,5 MB');
    expect(formatSize(inLang('ja'), 2560)).toBe('2.5 KB');
  });
});
