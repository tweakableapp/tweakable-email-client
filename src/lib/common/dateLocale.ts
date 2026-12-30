// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// dateLocale.ts - dates in the app's language, not the computer's: the Intl
// locale for a language (the system's own variant when it speaks that
// language, e.g. en-GB or de-CH, else a default one), a cached formatter, and
// the fixed date of the message lists.
//==============================================================================

import type { Lang } from './i18n';
import type { Translator } from './translator';

/**
 * The locale of a language the system does not speak (English for one this
 * table does not know). Every language of LANGS needs one: a test checks it.
 */
const DEFAULT_LOCALES: Record<string, string> = {
  en: 'en-US',
  fr: 'fr-CA',
  de: 'de-DE',
  es: 'es-ES',
  ja: 'ja-JP',
};

/**
 * The system's preferred locales (the browser's; none on the server).
 */
function systemLocales(): readonly string[] {
  return typeof navigator !== 'undefined' && Array.isArray(navigator.languages)
    ? navigator.languages
    : [];
}

/**
 * The Intl locale for the app's language `lang`: the first of `system` in that
 * language, so a British or Swiss user keeps their own date order, else the
 * language's default locale.
 */
export function dateLocale(lang: Lang, system: readonly string[] = systemLocales()): string {
  const own = system.find((locale) => locale.toLowerCase().split('-')[0] === lang);
  return own ?? DEFAULT_LOCALES[lang] ?? DEFAULT_LOCALES.en;
}

/**
 * The formatters already built, by locale + options.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * A timestamp (seconds) formatted with `options` in the app's language `lang`.
 */
export function formatDateIn(
  lang: Lang,
  secs: number,
  options: Intl.DateTimeFormatOptions,
): string {
  const locale = dateLocale(lang);
  const key = `${locale}|${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, formatter);
  }
  return formatter.format(new Date(secs * 1000));
}

/**
 * The fuller date the reading pane, the feeds and the reply / forward headers
 * show: day, short month, year and a 24h time.
 */
export const FULL_DATE: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
};

/**
 * The date of a message list's row (the mail's and the feeds', and the mail
 * reading pane's header): a fixed `YYYY-MM-DD, HH:MM` (24h, local time;
 * Japanese without the comma), built by hand so it reads the same whatever the
 * locale, with "today" / "yesterday" for the date part on the current or the
 * previous local day.
 */
export function listDate(tr: Translator, secs: number): string {
  const d = new Date(secs * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  // Local-midnight day index, so the comparison ignores the time of day.
  const dayOf = (x: Date) =>
    Math.floor(new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime() / 86400000);
  const delta = dayOf(new Date()) - dayOf(d);
  if (delta === 0)
    return tr.t(
      `today, ${time}`,
      `aujourd'hui, ${time}`,
      `heute, ${time}`,
      `hoy, ${time}`,
      `今日 ${time}`,
    );
  if (delta === 1)
    return tr.t(
      `yesterday, ${time}`,
      `hier, ${time}`,
      `gestern, ${time}`,
      `ayer, ${time}`,
      `昨日 ${time}`,
    );
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return tr.t(
    `${day}, ${time}`,
    `${day}, ${time}`,
    `${day}, ${time}`,
    `${day}, ${time}`,
    `${day} ${time}`,
  );
}
