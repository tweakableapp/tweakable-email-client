// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromProxyUrl, messageCsp, rewriteCssUrls, rewriteSrcset, toProxyUrl } from './messageHtml';

/**
 * The proxy URLs carry the page's origin (location.origin); the unit tests run
 * in Node.
 */
const ORIGIN = 'http://127.0.0.1:43123';
beforeAll(() => {
  (globalThis as { location?: { origin: string } }).location = { origin: ORIGIN };
});
afterAll(() => {
  delete (globalThis as { location?: unknown }).location;
});

describe('toProxyUrl / fromProxyUrl', () => {
  it('round-trips a remote URL, query string and non-ASCII included', () => {
    for (const url of [
      'https://example.com/logo.png',
      'http://example.com/a.gif?x=1&y="2"&z=<3>',
      'https://example.com/café/été.png?q=✓',
    ]) {
      const proxied = toProxyUrl(url);
      expect(proxied).toMatch(new RegExp(`^${ORIGIN}/api/imgproxy\\?u=[A-Za-z0-9_-]+$`));
      expect(fromProxyUrl(proxied)).toBe(url);
    }
  });

  it('makes a protocol-relative URL https', () => {
    expect(fromProxyUrl(toProxyUrl('//example.com/p.png'))).toBe('https://example.com/p.png');
  });

  it('leaves local and relative URLs alone, and never proxies twice', () => {
    for (const url of ['', 'data:image/png;base64,AAAA', 'cid:part1', 'images/a.png', null]) {
      expect(toProxyUrl(url)).toBeNull();
    }
    expect(toProxyUrl(toProxyUrl('https://example.com/a.png'))).toBeNull();
  });

  it('restores a proxy URL from another loopback port (the backend restarted)', () => {
    const u = toProxyUrl('https://example.com/a.png')!.replace(ORIGIN, 'http://localhost:5999');
    expect(fromProxyUrl(u)).toBe('https://example.com/a.png');
  });

  it('only takes loopback image-proxy URLs', () => {
    const q = toProxyUrl('https://example.com/a.png')!.split('?')[1];
    expect(fromProxyUrl(`https://example.com/api/imgproxy?${q}`)).toBeNull();
    expect(fromProxyUrl(`${ORIGIN}/api/other?${q}`)).toBeNull();
    expect(fromProxyUrl('https://example.com/a.png')).toBeNull();
    expect(fromProxyUrl(`${ORIGIN}/api/imgproxy?u=__`)).toBeNull(); // not valid UTF-8
  });
});

describe('rewriteSrcset / rewriteCssUrls', () => {
  it('round-trips every srcset entry, keeping the descriptors', () => {
    const srcset =
      'https://example.com/a.png 1x, https://example.com/b.png 2x, data:image/png;base64,AA 3x';
    const proxied = rewriteSrcset(srcset, toProxyUrl);
    expect(proxied).not.toContain('https://example.com');
    expect(proxied).toContain('data:image/png;base64,AA 3x');
    expect(rewriteSrcset(proxied, fromProxyUrl)).toBe(srcset);
  });

  it('keeps a srcset with nothing to rewrite exactly as written', () => {
    for (const srcset of [
      'a.png 1x,b.png 2x',
      'data:image/png;base64,AA,data:image/png;base64,BB 2x',
    ]) {
      expect(rewriteSrcset(srcset, fromProxyUrl)).toBe(srcset);
    }
    expect(
      rewriteSrcset('https://example.com/a.png, https://example.com/b.png 2x', toProxyUrl),
    ).toMatch(
      /^http:\/\/127\.0\.0\.1:43123\/api\/imgproxy\?u=[\w-]+, http:\/\/127\.0\.0\.1:43123\/api\/imgproxy\?u=[\w-]+ 2x$/,
    );
  });

  it('round-trips CSS url() in every quoting', () => {
    const css =
      'background: url(https://example.com/a.png); b: url("https://example.com/b.png"); c: url( \'//example.com/c.png\' ); d: url(data:image/gif;base64,R0)';
    const proxied = rewriteCssUrls(css, toProxyUrl);
    expect(proxied).not.toContain('example.com');
    expect(proxied).toContain('url(data:image/gif;base64,R0)');
    expect(rewriteCssUrls(proxied, fromProxyUrl)).toBe(
      css.replace("url( '//example.com/c.png' )", "url('https://example.com/c.png')"),
    );
  });
});

describe('messageCsp img-src', () => {
  /**
   * The img-src directive of a CSP.
   */
  const imgSrc = (csp: string) => csp.split('; ').find((d) => d.startsWith('img-src'));

  it('allows inline images only, by default', () => {
    expect(imgSrc(messageCsp(false))).toBe('img-src data:');
  });

  it('adds only the inline-image route for oversized inline images', () => {
    expect(imgSrc(messageCsp(false, true))).toBe(`img-src data: ${ORIGIN}/api/inline-image`);
  });

  it('allows the app origin for an allowed sender (the route included)', () => {
    expect(imgSrc(messageCsp(true))).toBe(`img-src data: ${ORIGIN}`);
    expect(imgSrc(messageCsp(true, true))).toBe(`img-src data: ${ORIGIN}`);
  });
});
