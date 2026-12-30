// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// feedsService.ts - subscribed feeds: the CRUD behind Settings > Feeds, the
// refresh (fetch + store new items, with the 30-minute guard for the automatic
// poll), and the items the feeds view reads.
// Purely local: no vault, no credentials, no server to write read state back
// to.
//==============================================================================

import type { ContextServer } from '../context';
import { execute, getRow, getRows, runInTransaction } from '../dbUtils';
import { nowSecs } from '../time';
import { emit } from '../events';
import { errText, logError, logInfo } from '../log';
import { fetchFeed, type NewFeedItem } from './feedFetch';

export interface Feed {
  id: number;
  name: string;
  url: string;
}

export interface FeedItem {
  id: number;
  feedId: number;
  feedName: string;
  guid: string;
  title: string;
  author: string;
  link: string;
  contentHtml: string;
  published: number;
  unread: boolean;
}

export interface FeedRefreshResult {
  feedId: number;
  feedName: string;
  ok: boolean;
  added: number;
  error: string;
}

/**
 * The automatic poll refetches a feed at most this often.
 */
const FEED_MIN_INTERVAL = 30 * 60;

export function feedsList(context: ContextServer): Promise<Feed[]> {
  return getRows<Feed>(
    context,
    'SELECT id, name, url FROM feeds ORDER BY lower_unicode(name), lower_unicode(url)',
  );
}

function clean(context: ContextServer, raw: any): { name: string; url: string } {
  const name = String(raw?.name ?? '').trim();
  const url = String(raw?.url ?? '').trim();
  if (!url)
    throw new Error(
      context.t(
        'The feed URL is empty.',
        "L'URL du flux est vide.",
        'Die Feed-URL ist leer.',
        'La URL del canal está vacía.',
        'フィードのURLが入力されていません。',
      ),
    );
  return { name, url };
}

export async function feedCreate(context: ContextServer, raw: any): Promise<Feed> {
  const f = clean(context, raw);
  const feed = (await getRow<Feed>(
    context,
    'INSERT INTO feeds (name, url, created_at) VALUES (?, ?, ?) RETURNING id, name, url',
    [f.name, f.url, nowSecs()],
  ))!;
  logInfo('feeds', `created #${feed.id}`);
  return feed;
}

export async function feedUpdate(context: ContextServer, id: number, raw: any): Promise<Feed> {
  const f = clean(context, raw);
  const feed = await getRow<Feed>(
    context,
    'UPDATE feeds SET name = ?, url = ? WHERE id = ? RETURNING id, name, url',
    [f.name, f.url, id],
  );
  if (!feed) throw new Error(`no feed with id ${id}`);
  logInfo('feeds', `updated #${id}`);
  return feed;
}

export async function feedDelete(context: ContextServer, id: number): Promise<void> {
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM feeds WHERE id = ? RETURNING id',
    [id],
  );
  if (!deleted) throw new Error(`no feed with id ${id}`);
  logInfo('feeds', `deleted #${id}`);
}

/**
 * Store a fetch's items; returns how many are new. A feed may change the id
 * scheme of its entries (say, from hash guids to URLs): an unknown guid whose
 * entry matches a stored one - same link, and same title or same date, and that
 * stored guid is absent from this fetch - re-keys that stored item instead of
 * adding a duplicate, so its read state is kept.
 */
export async function insertItems(
  context: ContextServer,
  feedId: number,
  items: NewFeedItem[],
): Promise<number> {
  const now = nowSecs();
  const fetched = new Set(items.map((it) => it.guid));
  let added = 0;
  for (const it of items) {
    const stored = await getRow(
      context,
      'SELECT 1 FROM feed_items WHERE feed_id = ? AND guid = ?',
      [feedId, it.guid],
    );
    if (stored) continue;
    if (it.link) {
      const sameEntry = await getRows<{ id: number; guid: string }>(
        context,
        `SELECT id, guid FROM feed_items
          WHERE feed_id = ? AND link = ? AND (title = ? OR (published = ? AND published <> 0))`,
        [feedId, it.link, it.title, it.published],
      );
      const matches = sameEntry.filter((r) => !fetched.has(r.guid));
      if (matches.length === 1) {
        await execute(
          context,
          `UPDATE feed_items SET guid = ?, title = ?, author = ?, content_html = ?, published = ?
            WHERE id = ?`,
          [it.guid, it.title, it.author, it.contentHtml, it.published, matches[0].id],
        );
        continue;
      }
    }
    const inserted = await getRow<{ id: number }>(
      context,
      `INSERT OR IGNORE INTO feed_items
         (feed_id, guid, title, author, link, content_html, published, unread, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?) RETURNING id`,
      [feedId, it.guid, it.title, it.author, it.link, it.contentHtml, it.published, now],
    );
    if (inserted) added++;
  }
  return added;
}

/**
 * Fetch feeds (one, or all when `feedId` is null) and store their new items.
 * `force` bypasses the 30-minute guard (a manual Update); the automatic poll
 * leaves it off. A failure is per feed - one dead feed never stops the others.
 * Emits feed://progress per feed and feed://done at the end.
 */
export async function feedsRefresh(
  context: ContextServer,
  feedId: number | null,
  force: boolean,
): Promise<FeedRefreshResult[]> {
  const now = nowSecs();
  const feeds = await getRows<{
    id: number;
    name: string;
    url: string;
    last_fetched: number;
    etag: string;
    last_modified: string;
  }>(
    context,
    `SELECT id, name, url, last_fetched, etag, last_modified FROM feeds
     ${feedId !== null ? 'WHERE id = ?' : ''} ORDER BY id`,
    feedId !== null ? [feedId] : [],
  );
  const results: FeedRefreshResult[] = [];
  for (const feed of feeds) {
    if (!force && feed.last_fetched !== 0 && now - feed.last_fetched < FEED_MIN_INTERVAL) continue;
    emit('feed://progress', { feedId: feed.id, feedName: feed.name });
    try {
      const outcome = await fetchFeed(feed.url, feed.etag, feed.last_modified);
      let added = 0;
      await runInTransaction(context, async (ctx) => {
        if (outcome.kind === 'fetched') added = await insertItems(ctx, feed.id, outcome.items);
        const etag = outcome.kind === 'fetched' ? outcome.etag : feed.etag;
        const lastModified = outcome.kind === 'fetched' ? outcome.lastModified : feed.last_modified;
        await execute(
          ctx,
          'UPDATE feeds SET last_fetched = ?, etag = ?, last_modified = ? WHERE id = ?',
          [now, etag, lastModified, feed.id],
        );
      });
      if (outcome.kind === 'fetched') logInfo('feeds', `${feed.name}: ${added} new`);
      results.push({ feedId: feed.id, feedName: feed.name, ok: true, added, error: '' });
    } catch (e) {
      logError('feeds', `${feed.name}: ${errText(e)}`);
      results.push({
        feedId: feed.id,
        feedName: feed.name,
        ok: false,
        added: 0,
        error: errText(e),
      });
    }
  }
  emit('feed://done', results);
  return results;
}

interface FeedItemRow {
  id: number;
  feed_id: number;
  feed_name: string;
  guid: string;
  title: string;
  author: string;
  link: string;
  content_html: string;
  published: number;
  unread: number;
}

/**
 * A feed's items (or every feed's), newest first. The content ships with the
 * row.
 */
export async function feedItemsList(
  context: ContextServer,
  feedId: number | null,
  limit = 500,
): Promise<FeedItem[]> {
  const rows = await getRows<FeedItemRow>(
    context,
    `SELECT i.id, i.feed_id, f.name AS feed_name, i.guid, i.title, i.author, i.link, i.content_html,
            i.published, i.unread
     FROM feed_items i JOIN feeds f ON f.id = i.feed_id
     ${feedId !== null ? 'WHERE i.feed_id = ?' : ''}
     ORDER BY i.published DESC, i.id DESC LIMIT ?`,
    feedId !== null ? [feedId, Math.max(1, limit)] : [Math.max(1, limit)],
  );
  return rows.map((r) => ({
    id: r.id,
    feedId: r.feed_id,
    feedName: r.feed_name,
    guid: r.guid,
    title: r.title,
    author: r.author,
    link: r.link,
    contentHtml: r.content_html,
    published: r.published,
    unread: !!r.unread,
  }));
}

export async function feedItemSetRead(
  context: ContextServer,
  id: number,
  read: boolean,
): Promise<void> {
  const updated = await getRow<{ id: number }>(
    context,
    'UPDATE feed_items SET unread = ? WHERE id = ? RETURNING id',
    [read ? 0 : 1, id],
  );
  if (!updated) throw new Error(`no feed item with id ${id}`);
}

/**
 * "Mark all as read" for one feed or every feed. Returns how many unread rows
 * were cleared.
 */
export async function feedMarkAllRead(
  context: ContextServer,
  feedId: number | null,
): Promise<number> {
  const cleared =
    feedId !== null
      ? await getRows<{ id: number }>(
          context,
          'UPDATE feed_items SET unread = 0 WHERE feed_id = ? AND unread = 1 RETURNING id',
          [feedId],
        )
      : await getRows<{ id: number }>(
          context,
          'UPDATE feed_items SET unread = 0 WHERE unread = 1 RETURNING id',
        );
  return cleared.length;
}

/**
 * Unread items per feed, shaped like the mail counts (role "feeds", accountId =
 * the FEED id).
 */
export async function feedUnreadCounts(context: ContextServer) {
  const rows = await getRows<{ feed_id: number; n: number }>(
    context,
    'SELECT feed_id, COUNT(*) AS n FROM feed_items WHERE unread = 1 GROUP BY feed_id',
  );
  return rows.map((r) => ({ role: 'feeds', accountId: r.feed_id, count: r.n }));
}
