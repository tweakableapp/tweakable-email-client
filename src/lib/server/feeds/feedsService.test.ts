// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for storing a fetch's feed items (insertItems), against a
// THROWAWAY SQLite database (TWEAKABLE_APP_DIR points at a temp folder):
// idempotent re-fetch, and a feed that changes the guids of its entries re-keys
// the stored items instead of duplicating them.
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import { execute, getRows } from '../dbUtils';
import type { NewFeedItem } from './feedFetch';
import { insertItems } from './feedsService';

let tmpDir: string;
const context = ContextServer.createBasic('en');

function item(guid: string, slug: string, published = 1000): NewFeedItem {
  return {
    guid,
    title: `Post ${slug}`,
    author: '',
    link: `https://blog.example.com/${slug}`,
    contentHtml: '<p>x</p>',
    published,
  };
}

const rowsOf = (feedId: number) =>
  getRows<{ guid: string; unread: number }>(
    context,
    'SELECT guid, unread FROM feed_items WHERE feed_id = ? ORDER BY id',
    [feedId],
  );

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'email-feeds-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
  await execute(
    context,
    `INSERT INTO feeds (id, name, url, created_at)
       VALUES (1, 'Blog', 'https://blog.example.com/rss', 100),
              (2, 'Home links', 'https://home.example.com/rss', 100)`,
  );
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('insertItems', () => {
  it('stores new items once and ignores a re-fetch', async () => {
    expect(await insertItems(context, 1, [item('h1', 'a'), item('h2', 'b')])).toBe(2);
    expect(await insertItems(context, 1, [item('h1', 'a'), item('h2', 'b')])).toBe(0);
    expect(await rowsOf(1)).toHaveLength(2);
  });

  it('re-keys items whose guid changed, keeping their read state', async () => {
    await execute(context, "UPDATE feed_items SET unread = 0 WHERE guid = 'h1'");
    const next = [
      item('https://blog.example.com/a', 'a'),
      item('https://blog.example.com/b', 'b'),
      item('https://blog.example.com/c', 'c'),
    ];
    expect(await insertItems(context, 1, next)).toBe(1);
    expect(await rowsOf(1)).toEqual([
      { guid: 'https://blog.example.com/a', unread: 0 },
      { guid: 'https://blog.example.com/b', unread: 1 },
      { guid: 'https://blog.example.com/c', unread: 1 },
    ]);
  });

  it('keeps distinct entries that share a link', async () => {
    const home = (guid: string, published: number): NewFeedItem => ({
      ...item(guid, 'x', published),
      title: guid,
      link: 'https://home.example.com/',
    });
    expect(await insertItems(context, 2, [home('n1', 1000), home('n2', 2000)])).toBe(2);
    // n1 is still in the feed, n2 left it: a new entry with another title and
    // date is new.
    expect(await insertItems(context, 2, [home('n1', 1000), home('n3', 3000)])).toBe(1);
    expect((await rowsOf(2)).map((r) => r.guid)).toEqual(['n1', 'n2', 'n3']);
  });
});
