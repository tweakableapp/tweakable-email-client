// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// inlineImages.ts - the reading pane's OVERSIZED inline images. A `data:`
// image of about 1.5 MB or more is a URL longer than Chromium carries between
// its processes, so a right-click on it reaches the main process with no image
// address and the image menu cannot show. MessageFrame registers each such
// image with the backend before it renders the message and points the frame's
// <img> at the short URL it gets back (/api/inline-image?t=<token>, served by
// src/lib/server/mail/inlineImages.ts). DISPLAY ONLY: the stored message HTML
// keeps its `data:` image.
//==============================================================================

import { invoke } from '$lib/client/backend';
import { INLINE_IMAGE_PATH } from '$lib/common/inlineImagePath';

/**
 * The URL length from which an inline image is served under a short URL
 * instead. Chromium's limit is 2 MiB (2,097,152 characters); this stays well
 * under it.
 */
export const INLINE_URL_LIMIT = 1_000_000;

/**
 * A registered image: its `data:` URL -> its short URL.
 */
export type InlineImageMap = ReadonlyMap<string, string>;

/**
 * The `data:` image sources in `html` too long to show under their own URL
 * (each once, in document order). Cheap for the common message: one shorter
 * than the limit has none, without being parsed.
 */
export function oversizedInlineImages(html: string): string[] {
  if (html.length < INLINE_URL_LIMIT) return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found = new Set<string>();
  for (const img of doc.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src') ?? '';
    if (src.length >= INLINE_URL_LIMIT && /^data:image\//i.test(src)) found.add(src);
  }
  return [...found];
}

/**
 * Register each image with the backend; the map holds the ones it accepted (a
 * refused or failed one is left out and keeps its `data:` URL on screen).
 */
export async function registerInlineImages(sources: string[]): Promise<InlineImageMap> {
  const map = new Map<string, string>();
  for (const src of sources) {
    const r = await invoke<{ token: string }>('inline_image_register', { url: src });
    if (r?.token) map.set(src, `${location.origin}${INLINE_IMAGE_PATH}?t=${r.token}`);
  }
  return map;
}

/**
 * Point every <img> whose source is a registered image at its short URL.
 * Returns whether any was swapped (only then does the frame's CSP need the
 * route).
 */
export function swapInlineImages(root: ParentNode, map: InlineImageMap): boolean {
  if (map.size === 0) return false;
  let swapped = false;
  for (const img of root.querySelectorAll('img[src]')) {
    const short = map.get(img.getAttribute('src') ?? '');
    if (short) {
      img.setAttribute('src', short);
      swapped = true;
    }
  }
  return swapped;
}

/**
 * Whether `url` is a registered image's short URL - an inline image, which has
 * no location of its own to copy.
 */
export function isInlineImageUrl(url: string): boolean {
  try {
    return new URL(url).pathname === INLINE_IMAGE_PATH;
  } catch {
    return false;
  }
}
