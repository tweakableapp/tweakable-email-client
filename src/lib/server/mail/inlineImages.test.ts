// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit test: the oversized inline images' store (inlineImages.ts) and its use
// by a right-click's Save image / Open image (decodeImageSource).
//==============================================================================

import { describe, expect, it } from 'vitest';
import { ContextServer } from '../context';
import { decodeDataUrl, inlineImage, inlineImageToken, registerInlineImage } from './inlineImages';
import { decodeImageSource } from './imgproxy';

/**
 * A `data:` URL of `bytes` as `type`.
 */
function dataUrl(type: string, bytes: Buffer): string {
  return `data:${type};base64,${bytes.toString('base64')}`;
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]);

/**
 * A server context in English (decodeImageSource / decodeDataUrl word their
 * errors with it).
 */
const EN = { t: (en: string) => en };

describe('decodeDataUrl', () => {
  it('decodes base64 and percent-encoded data URLs, MIME lowercased', () => {
    expect(decodeDataUrl(EN, dataUrl('IMAGE/JPEG', JPEG))).toEqual([JPEG, 'image/jpeg']);
    expect(decodeDataUrl(EN, 'data:image/svg+xml,%3Csvg%2F%3E')).toEqual([
      Buffer.from('<svg/>'),
      'image/svg+xml',
    ]);
  });

  it('refuses what is not a data URL', () => {
    expect(() => decodeDataUrl(EN, 'https://example.com/a.png')).toThrow();
    expect(() => decodeDataUrl(EN, 'data:image/png;base64')).toThrow();
  });

  it("words a malformed one's error in the user's language", () => {
    expect(() => decodeDataUrl(ContextServer.createBasic('de'), 'data:image/png;base64')).toThrow(
      'fehlerhafte Daten-URL',
    );
  });
});

describe('registerInlineImage', () => {
  it('keeps an image under a content token and serves it back', () => {
    const token = registerInlineImage(dataUrl('image/jpeg', JPEG));
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(inlineImage(token)).toEqual({ bytes: JPEG, type: 'image/jpeg' });
    // The same image again: the same entry.
    expect(registerInlineImage(dataUrl('image/jpeg', JPEG))).toBe(token);
  });

  it('refuses anything but an image', () => {
    expect(() => registerInlineImage(dataUrl('text/html', Buffer.from('<p>x</p>')))).toThrow();
    expect(() => registerInlineImage('data:image/png;base64,')).toThrow();
  });

  it('knows nothing of an unregistered token', () => {
    expect(inlineImage('0'.repeat(64))).toBeNull();
  });
});

describe('inlineImageToken', () => {
  it('reads the token of the route URL only', () => {
    expect(inlineImageToken('http://127.0.0.1:43123/api/inline-image?t=abc')).toBe('abc');
    expect(inlineImageToken('http://127.0.0.1:43123/api/imgproxy?u=abc')).toBeNull();
    expect(inlineImageToken('not a url')).toBeNull();
  });
});

describe('decodeImageSource (Save image / Open image)', () => {
  it('saves an oversized inline image from its short URL', async () => {
    const token = registerInlineImage(dataUrl('image/jpeg', JPEG));
    const url = `http://127.0.0.1:43123/api/inline-image?t=${token}`;
    expect(await decodeImageSource(EN, url)).toEqual([JPEG, 'image.jpg']);
  });

  it('says so when the image is gone', async () => {
    const url = `http://127.0.0.1:43123/api/inline-image?t=${'0'.repeat(64)}`;
    await expect(decodeImageSource(EN, url)).rejects.toThrow(/no longer available/);
  });
});
