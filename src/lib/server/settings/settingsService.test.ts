// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit test for the app's interface language (settingsService getLang /
// saveLang), against a THROWAWAY SQLite database (TWEAKABLE_APP_DIR points at a
// temp folder, set before the first query opens it).
//
// A new app starts in the language the Core passes (TWEAKABLE_DEFAULT_LANG =
// the assistant's language); once the user picks one in Settings > Language,
// that saved choice wins over the Core's.
//==============================================================================

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import { defaultLang, getLang, saveLang } from './settingsService';

let tmpDir: string;

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tweakable-app-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env.TWEAKABLE_DEFAULT_LANG;
});

describe('settingsService language', () => {
  const context = ContextServer.createBasic('en');

  it('defaults to the language the Core passes, else English', () => {
    expect(defaultLang()).toBe('en');
    process.env.TWEAKABLE_DEFAULT_LANG = 'fr';
    expect(defaultLang()).toBe('fr');
    process.env.TWEAKABLE_DEFAULT_LANG = 'it';
    expect(defaultLang()).toBe('en');
  });

  it('starts in the Core language while no language is saved', async () => {
    process.env.TWEAKABLE_DEFAULT_LANG = 'fr';
    expect(await getLang(context)).toBe('fr');
  });

  it('keeps the saved language over the Core language', async () => {
    process.env.TWEAKABLE_DEFAULT_LANG = 'fr';
    expect(await saveLang(context, 'en')).toBe('en');
    expect(await getLang(context)).toBe('en');
    expect(await saveLang(context, 'fr')).toBe('fr');
    process.env.TWEAKABLE_DEFAULT_LANG = 'en';
    expect(await getLang(context)).toBe('fr');
  });
});
