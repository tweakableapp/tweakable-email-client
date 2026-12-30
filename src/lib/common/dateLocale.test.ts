// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the dates in the app's language (dateLocale.ts).
//==============================================================================

import { describe, expect, it } from 'vitest';
import { FULL_DATE, dateLocale, formatDateIn, listDate } from './dateLocale';
import { LANGS, translate } from './i18n';

describe('dateLocale', () => {
  it("keeps the system's own variant of the app's language", () => {
    expect(dateLocale('en', ['en-GB', 'fr-CA'])).toBe('en-GB');
    expect(dateLocale('de', ['fr-CA', 'de-CH'])).toBe('de-CH');
  });

  it('falls back to the language default when the system does not speak it', () => {
    expect(dateLocale('ja', ['en-US'])).toBe('ja-JP');
    expect(dateLocale('es', [])).toBe('es-ES');
    expect(dateLocale('fr', [])).toBe('fr-CA');
  });

  it('has a default locale for every language of the app', () => {
    for (const lang of LANGS) expect(dateLocale(lang, []).split('-')[0]).toBe(lang);
  });

  it('uses English for a language it does not know', () => {
    expect(dateLocale('xx', [])).toBe('en-US');
  });
});

describe('formatDateIn', () => {
  // 2026-12-25 12:00 UTC: the same day in every time zone a test runs in.
  const secs = Date.UTC(2026, 11, 25, 12, 0) / 1000;

  it("writes the month in the app's language", () => {
    expect(formatDateIn('ja', secs, { month: 'long' })).toBe('12月');
    expect(formatDateIn('de', secs, { month: 'long' })).toBe('Dezember');
  });

  it('gives the full date a year and a 24h time', () => {
    const full = formatDateIn('ja', secs, FULL_DATE);
    expect(full).toContain('2026');
    expect(full).toMatch(/\d{2}:\d{2}/);
  });
});

describe('listDate', () => {
  const tr = (lang: string) => ({
    t: (en: string, fr: string, de: string, es: string, ja: string) =>
      translate(lang, en, fr, de, es, ja),
  });

  it('says today / yesterday, else the fixed date', () => {
    const now = new Date();
    now.setHours(9, 5, 0, 0);
    const secs = Math.floor(now.getTime() / 1000);
    expect(listDate(tr('en'), secs)).toBe('today, 09:05');
    expect(listDate(tr('ja'), secs - 86400)).toBe('昨日 09:05');
    const old = Math.floor(new Date(2026, 0, 2, 13, 7).getTime() / 1000);
    expect(listDate(tr('fr'), old)).toBe('2026-01-02, 13:07');
    expect(listDate(tr('ja'), old)).toBe('2026-01-02 13:07');
  });
});
