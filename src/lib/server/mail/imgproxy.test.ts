// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// imgproxy.test.ts - the image proxy's fetch: the retry with an honest
// User-Agent (a bot filter that blocks the browser-like first try with a 403
// or an HTML challenge page), and its errors in the user's language.
//==============================================================================

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextServer } from '../context';
import { fetchImage, ProxyError, takeImage } from './imgproxy';

/**
 * The request's context, in English (the proxy words its errors with it).
 */
const EN = ContextServer.createBasic('en');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

/**
 * Stub the global fetch with one response per call, in order; returns the
 * mock so a test can read the User-Agent each call sent.
 */
function stubFetch(...responses: Response[]) {
  const mock = vi.fn();
  for (const r of responses) mock.mockResolvedValueOnce(r);
  vi.stubGlobal('fetch', mock);
  return mock;
}

/**
 * The User-Agent header of the n-th fetch call.
 */
function userAgentOf(mock: ReturnType<typeof vi.fn>, n: number): string {
  return mock.mock.calls[n][1].headers['user-agent'];
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchImage', () => {
  it('serves the image from the first, browser-like request', async () => {
    const mock = stubFetch(new Response(PNG, { headers: { 'content-type': 'image/png' } }));
    const [bytes, type] = await fetchImage(EN, 'https://cdn.example.com/a.png');
    expect(type).toBe('image/png');
    expect(bytes.equals(PNG)).toBe(true);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(userAgentOf(mock, 0)).toContain('Chrome/');
  });

  it('retries a 403 once with the honest User-Agent', async () => {
    const mock = stubFetch(
      new Response('{"error":"Request blocked by security policy."}', { status: 403 }),
      new Response(PNG, { headers: { 'content-type': 'image/png' } }),
    );
    const [, type] = await fetchImage(EN, 'https://example.com/images/logo.png');
    expect(type).toBe('image/png');
    expect(mock).toHaveBeenCalledTimes(2);
    expect(userAgentOf(mock, 0)).toContain('Chrome/');
    expect(userAgentOf(mock, 1)).not.toContain('Chrome/');
  });

  it('retries an HTML challenge page served with a 200', async () => {
    const mock = stubFetch(
      new Response('<!doctype html><title>Client Challenge</title>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
      new Response(PNG, { headers: { 'content-type': 'image/png' } }),
    );
    const [, type] = await fetchImage(EN, 'https://example.com/img/email/logo.gif');
    expect(type).toBe('image/png');
    expect(mock).toHaveBeenCalledTimes(2);
    expect(userAgentOf(mock, 1)).not.toContain('Chrome/');
  });

  it('refuses an HTML page that the retry still serves', async () => {
    const html = () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } });
    const mock = stubFetch(html(), html());
    const err = await fetchImage(EN, 'https://example.com/page.png').catch((e) => e);
    expect(err).toBeInstanceOf(ProxyError);
    expect(err.status).toBe(415);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('gives up with the status when the retry is refused too', async () => {
    const mock = stubFetch(new Response('', { status: 403 }), new Response('', { status: 403 }));
    const err = await fetchImage(EN, 'https://example.com/x.png').catch((e) => e);
    expect(err).toBeInstanceOf(ProxyError);
    expect(err.status).toBe(403);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('does not retry another error status', async () => {
    const mock = stubFetch(new Response('', { status: 404 }));
    const err = await fetchImage(EN, 'https://example.com/missing.png').catch((e) => e);
    expect(err.status).toBe(404);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("words its errors in the user's language", async () => {
    stubFetch(new Response('', { status: 404 }));
    const de = ContextServer.createBasic('de');
    const err = await fetchImage(de, 'https://example.com/missing.png').catch((e) => e);
    expect(err.message).toBe(
      'der entfernte Server antwortete mit 404 für https://example.com/missing.png',
    );
    const blocked = await fetchImage(de, 'http://127.0.0.1/a.png').catch((e) => e);
    expect(blocked.message).toBe('blockierter Host: 127.0.0.1');
  });
});

describe('takeImage', () => {
  it("words an expired image's error in the user's language", () => {
    expect(() => takeImage(ContextServer.createBasic('ja'), 'gone')).toThrow(
      '画像はもう利用できません。もう一度お試しください',
    );
  });
});
