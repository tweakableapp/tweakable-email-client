// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// settingsService.ts - business logic for persisted app settings: the interface
// language. (The mail layout blob, the main send-from, the message font, ...
// are plain keys written by the page through the settings_get / settings_set
// commands - src/lib/server/commands.ts.)
//==============================================================================

import { runInTransaction } from '../dbUtils';
import { getSetting, upsertSetting } from './settingsRepository';
import type { ContextServer } from '../context';

const LANG_KEY = 'lang';

// The app's OWN interface language (en | fr), persisted in the app's database.
// Seeded on the server (+layout.server.ts) so the first render is already in
// the right language, and switched live from Settings > General.

/**
 * The language the app starts in while none is saved: the one the Core passes
 * (its assistant's language, TWEAKABLE_DEFAULT_LANG), else English - also when
 * the app runs without a Core.
 */
export function defaultLang(): 'en' | 'fr' {
  return process.env.TWEAKABLE_DEFAULT_LANG === 'fr' ? 'fr' : 'en';
}

/**
 * The interface language: the one saved in Settings > General, else
 * defaultLang(). Read on the server so the first render is already in the right
 * language.
 */
export async function getLang(context: ContextServer): Promise<'en' | 'fr'> {
  const saved = await getSetting(context, LANG_KEY);
  return saved === 'fr' || saved === 'en' ? saved : defaultLang();
}

/**
 * Persist the interface language (coerced to a supported value) in one
 * transaction.
 */
export async function saveLang(context: ContextServer, lang: unknown): Promise<'en' | 'fr'> {
  const clean = lang === 'fr' ? 'fr' : 'en';
  await runInTransaction(context, (ctx) => upsertSetting(ctx, LANG_KEY, clean));
  return clean;
}
