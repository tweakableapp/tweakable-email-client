// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the feed mapping (feedsmith's parsed document -> our flat item
// list): RSS 2.0, Atom and JSON Feed must all land in the same shape, with a
// stable guid even when the entry has none.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { parseFeed } from 'feedsmith';

import { feedItemsOf } from './feedFetch';

describe('feedItemsOf', () => {
  it('maps an RSS 2.0 item (content:encoded wins over the description)', () => {
    const rss = `<?xml version="1.0"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel><title>T</title>
    <item><title>A</title><link>https://example.com/a</link><guid>g1</guid>
      <pubDate>Tue, 10 Jun 2025 04:00:00 GMT</pubDate><description>sum</description>
      <content:encoded><![CDATA[<p>Full</p>]]></content:encoded><dc:creator>Bob</dc:creator></item>
    <item><title>No guid</title><link>https://example.com/b</link></item>
  </channel>
</rss>`;
    const items = feedItemsOf(parseFeed(rss) as any);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      guid: 'g1',
      title: 'A',
      author: 'Bob',
      link: 'https://example.com/a',
      contentHtml: '<p>Full</p>',
      published: Date.UTC(2025, 5, 10, 4) / 1000,
    });
    // No guid: the link stands in, so a re-fetch stays idempotent.
    expect(items[1].guid).toBe('https://example.com/b');
  });

  it('maps an Atom entry', () => {
    const atom = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
  <entry><id>urn:1</id><title>B</title><link href="https://example.com/b"/>
    <updated>2025-06-10T04:00:00Z</updated><author><name>Al</name></author>
    <content type="html">&lt;p&gt;Hi&lt;/p&gt;</content></entry>
</feed>`;
    expect(feedItemsOf(parseFeed(atom) as any)).toEqual([
      {
        guid: 'urn:1',
        title: 'B',
        author: 'Al',
        link: 'https://example.com/b',
        contentHtml: '<p>Hi</p>',
        published: Date.UTC(2025, 5, 10, 4) / 1000,
      },
    ]);
  });

  it('maps a JSON Feed item', () => {
    const json = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'T',
      items: [
        {
          id: 'j1',
          url: 'https://example.com/j',
          title: 'J',
          content_html: '<p>J</p>',
          date_published: '2025-06-10T04:00:00Z',
          authors: [{ name: 'Jo' }],
        },
      ],
    });
    expect(feedItemsOf(parseFeed(json) as any)[0]).toMatchObject({
      guid: 'j1',
      title: 'J',
      author: 'Jo',
      link: 'https://example.com/j',
      contentHtml: '<p>J</p>',
      published: Date.UTC(2025, 5, 10, 4) / 1000,
    });
  });
});
