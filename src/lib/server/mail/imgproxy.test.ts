// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// imgproxy.test.ts - the image proxy's fetch: the 403 retry with an honest
// User-Agent (a bot filter that blocks the browser-like first try).
//==============================================================================

import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchImage, ProxyError } from './imgproxy';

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
    const [bytes, type] = await fetchImage('https://cdn.example.com/a.png');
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
    const [, type] = await fetchImage('https://example.com/images/logo.png');
    expect(type).toBe('image/png');
    expect(mock).toHaveBeenCalledTimes(2);
    expect(userAgentOf(mock, 0)).toContain('Chrome/');
    expect(userAgentOf(mock, 1)).not.toContain('Chrome/');
  });

  it('gives up with the status when the retry is refused too', async () => {
    const mock = stubFetch(new Response('', { status: 403 }), new Response('', { status: 403 }));
    const err = await fetchImage('https://example.com/x.png').catch((e) => e);
    expect(err).toBeInstanceOf(ProxyError);
    expect(err.status).toBe(403);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('does not retry another error status', async () => {
    const mock = stubFetch(new Response('', { status: 404 }));
    const err = await fetchImage('https://example.com/missing.png').catch((e) => e);
    expect(err.status).toBe(404);
    expect(mock).toHaveBeenCalledTimes(1);
  });
});
