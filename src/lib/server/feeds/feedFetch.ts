// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// feedFetch.ts - RSS / Atom / RDF / JSON-feed fetching + parsing (the read side
// of the feeds feature, the counterpart to the IMAP sync for mail). A
// conditional HTTP GET (the stored ETag / Last-Modified, so an unchanged feed
// is a cheap 304), then feedsmith turns the document into a flat list of
// entries.
//==============================================================================

import { parseFeed } from 'feedsmith';

/**
 * A recent desktop-browser User-Agent: some feed hosts (Cloudflare-fronted
 * ones) answer a library's default agent with a 403, exactly as CDNs do for
 * images.
 */
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/**
 * Guards a hostile or broken upstream streaming forever.
 */
const MAX_BYTES = 10 * 1024 * 1024;

export interface NewFeedItem {
  guid: string;
  title: string;
  author: string;
  link: string;
  contentHtml: string;
  published: number;
}

export type FetchOutcome =
  | { kind: 'notModified' }
  | { kind: 'fetched'; items: NewFeedItem[]; etag: string; lastModified: string };

/**
 * A string out of a feedsmith value: a plain string, or a `{ value }` text
 * construct.
 */
function txt(v: any): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object' && 'value' in v) return txt(v.value);
  if (Array.isArray(v)) return txt(v[0]);
  return String(v);
}

function dateSecs(...candidates: any[]): number {
  for (const c of candidates) {
    const s = txt(c);
    if (!s) continue;
    const t = Date.parse(s);
    if (Number.isFinite(t) && t > 0) return Math.floor(t / 1000);
  }
  return 0;
}

function firstAuthor(item: any): string {
  const a = item?.authors?.[0] ?? item?.author;
  const fromObj = typeof a === 'object' && a ? txt(a.name ?? a.email ?? a) : txt(a);
  return (fromObj || txt(item?.dc?.creators?.[0] ?? item?.dc?.creator)).trim();
}

function atomLink(entry: any): string {
  const links: any[] = entry?.links ?? [];
  const alt = links.find((l) => !l.rel || l.rel === 'alternate') ?? links[0];
  return txt(alt?.href);
}

/**
 * feedsmith's parsed document -> our flat item list.
 */
export function feedItemsOf(doc: { format: string; feed: any }): NewFeedItem[] {
  const f = doc.feed ?? {};
  const raw: any[] = f.items ?? f.entries ?? [];
  return raw.map((it) => {
    let link: string;
    let guid: string;
    let content: string;
    let published: number;
    if (doc.format === 'atom') {
      link = atomLink(it);
      guid = txt(it.id);
      content = txt(it.content) || txt(it.summary);
      published = dateSecs(it.published, it.updated);
    } else if (doc.format === 'json') {
      // feedsmith keeps JSON Feed's own snake_case keys.
      link = txt(it.url ?? it.external_url);
      guid = txt(it.id);
      content = txt(it.content_html) || txt(it.content_text) || txt(it.summary);
      published = dateSecs(it.date_published, it.date_modified);
    } else {
      // rss / rdf
      link = txt(it.link);
      guid = txt(it.guid);
      content = txt(it.content?.encoded) || txt(it.description);
      published = dateSecs(it.pubDate, it.dc?.dates?.[0], it.dc?.date, it.atom?.updated);
    }
    const title = txt(it.title).trim();
    return {
      // An entry without its own id still needs a stable key, so a re-fetch
      // stays idempotent.
      guid: guid || link || `${title}|${published}`,
      title,
      author: firstAuthor(it),
      link,
      contentHtml: content,
      published,
    };
  });
}

/**
 * Read a response body with a size cap.
 */
async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel();
      throw new Error('the feed is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Fetch a feed with a conditional GET and parse it.
 */
export async function fetchFeed(
  url: string,
  etag: string,
  lastModified: string,
): Promise<FetchOutcome> {
  const headers: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept:
      'application/rss+xml, application/atom+xml, application/xml;q=0.9, application/json;q=0.9, text/xml;q=0.8, */*;q=0.5',
  };
  if (etag) headers['if-none-match'] = etag;
  if (lastModified) headers['if-modified-since'] = lastModified;
  let res: Response;
  try {
    res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(40_000) });
  } catch (e: any) {
    throw new Error(`could not reach the feed: ${e?.cause?.message ?? e?.message ?? e}`, {
      cause: e,
    });
  }
  if (res.status === 304) return { kind: 'notModified' };
  if (!res.ok) throw new Error(`feed server returned HTTP ${res.status}`);
  const body = await readCapped(res);
  let doc: any;
  try {
    doc = parseFeed(body);
  } catch (e: any) {
    throw new Error(`could not parse the feed: ${e?.message ?? e}`, { cause: e });
  }
  return {
    kind: 'fetched',
    items: feedItemsOf(doc),
    etag: res.headers.get('etag') ?? '',
    lastModified: res.headers.get('last-modified') ?? '',
  };
}
