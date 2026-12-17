// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// inlineImages.ts - the store behind /api/inline-image?t=<token>: a message's
// OVERSIZED inline (`data:`) images, served back to the reading pane's sealed
// frame under a short URL.
//
// Why: Chromium will not carry a URL over 2 MiB between its processes - it
// sends an empty one instead. A `data:` image of about 1.5 MB or more is a
// longer URL than that, so a right-click on it reaches the main process with
// no image address and the image menu (Save image / Open image) cannot show.
// The page (src/lib/client/inlineImages.ts) registers each such image here
// before it renders the message, and points the frame's <img> at the short
// URL instead. DISPLAY ONLY: the stored message HTML keeps its `data:` image,
// so a reply or a forward still carries the real one.
//
// Memory only, never the database: the bytes are already in the stored
// message. Content-addressed (the same image registered twice is one entry),
// and capped - the oldest entries go first.
//==============================================================================

import { createHash } from 'node:crypto';
import { INLINE_IMAGE_PATH } from '../../common/inlineImagePath';

/**
 * The most bytes the store keeps, all images together. Past it the oldest
 * entries are dropped (an image the frame still shows was already loaded).
 */
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * token -> the image. Map order = registration order (a re-registration moves
 * the entry to the end), so the first entries are the oldest.
 */
const store = new Map<string, { bytes: Buffer; type: string }>();
let totalBytes = 0;

/**
 * Decode a `data:` URL into its bytes and its MIME type (lowercase, without
 * parameters). Throws on a malformed one.
 */
export function decodeDataUrl(src: string): [Buffer, string] {
  const comma = src.indexOf(',');
  if (!/^data:/i.test(src) || comma < 0) throw new Error('malformed data URL');
  const meta = src.slice(5, comma);
  const data = src.slice(comma + 1);
  const mime = meta.split(';')[0].trim().toLowerCase();
  const bytes = /;base64/i.test(meta)
    ? Buffer.from(data.trim(), 'base64')
    : Buffer.from(decodeURIComponent(data), 'utf8');
  return [bytes, mime];
}

/**
 * Keep an inline image and return its token. Only an image (`data:image/...`)
 * is accepted: anything else could not show in an <img> anyway.
 */
export function registerInlineImage(dataUrl: string): string {
  const [bytes, type] = decodeDataUrl(dataUrl);
  if (!type.startsWith('image/') || bytes.length === 0) throw new Error('not an inline image');
  const token = createHash('sha256').update(type).update('\n').update(bytes).digest('hex');
  const known = store.get(token);
  if (known) {
    // Already there: move it to the end (the newest), so it is dropped last.
    store.delete(token);
    store.set(token, known);
    return token;
  }
  store.set(token, { bytes, type });
  totalBytes += bytes.length;
  for (const [oldest, entry] of store) {
    if (totalBytes <= MAX_TOTAL_BYTES || oldest === token) break;
    store.delete(oldest);
    totalBytes -= entry.bytes.length;
  }
  return token;
}

/**
 * The image behind a token, or null when the store does not hold it (never
 * registered, or dropped since).
 */
export function inlineImage(token: string): { bytes: Buffer; type: string } | null {
  return store.get(token) ?? null;
}

/**
 * The token of an inline-image URL (any origin: only the path counts), or
 * null when `url` is not one.
 */
export function inlineImageToken(url: string): string | null {
  try {
    const u = new URL(url);
    return u.pathname === INLINE_IMAGE_PATH ? (u.searchParams.get('t') ?? '') : null;
  } catch {
    return null;
  }
}
