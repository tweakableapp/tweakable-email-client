// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// messageHtml.ts - the hardening every untrusted message body (mail or feed
// entry) goes through before it is shown or printed: one place, shared by the
// sealed reading-pane frame (MessageFrame.svelte) and the print document
// (printMessage.ts), so both get the stripping, the remote-image handling and
// the CSP right the same way. Pure DOM work on an inert DOMParser document (no
// script runs, nothing is fetched).
//==============================================================================

import { INLINE_IMAGE_PATH } from '../common/inlineImagePath';

/**
 * base64url (no padding) of a string, matching the backend's base64url decode
 * (src/lib/server/mail/imgproxy.ts). UTF-8 first so a non-ASCII URL survives
 * btoa's Latin-1 input.
 */
function b64url(s: string): string {
  let bin = '';
  for (const byte of new TextEncoder().encode(s)) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * The app's own origin (http://127.0.0.1:<port>): the image proxy lives on its
 * backend.
 */
function proxyOrigin(): string {
  return typeof location !== 'undefined' ? location.origin : '';
}

/**
 * Turn one remote image URL into its image-proxy URL, or null to leave it
 * as-is. Only absolute http(s) (and protocol-relative, assumed https) can be
 * proxied; `data:`/`cid:` are local already and a scheme-less relative URL has
 * no base to resolve against, so both are left untouched.
 */
export function toProxyUrl(raw: string | null): string | null {
  const u = (raw ?? '').trim();
  if (u === '' || /^(data|cid):/i.test(u)) return null;
  let abs: string;
  if (/^https?:\/\//i.test(u)) abs = u;
  else if (u.startsWith('//')) abs = 'https:' + u;
  else return null;
  if (fromProxyUrl(abs) !== null) return null; // already proxied
  return `${proxyOrigin()}/api/imgproxy?u=${b64url(abs)}`;
}

/**
 * The reverse of toProxyUrl: the original remote URL behind an image-proxy URL,
 * or null when `raw` is not one. Matches any loopback origin, not only the
 * current one: the backend's port can change (a restart) while a compose window
 * still holds content proxied on the old one.
 */
const PROXY_URL =
  /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/api\/imgproxy\?u=([A-Za-z0-9_-]+)$/;

export function fromProxyUrl(raw: string | null): string | null {
  const m = PROXY_URL.exec((raw ?? '').trim());
  if (!m) return null;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(bin, (c) => c.charCodeAt(0)),
    );
  } catch {
    return null; // not a URL we encoded - leave it alone
  }
}

/**
 * One URL -> its replacement, or null to keep it.
 */
type UrlMap = (url: string) => string | null;

/**
 * Rewrite the URLs inside a `srcset` (`url [descriptors]`, comma-separated).
 * Only the URL tokens change; every separator and descriptor is kept as
 * written. A URL is a run of non-whitespace (the HTML rule), so the comma
 * inside a `data:` URL is part of it, not a separator.
 */
export function rewriteSrcset(value: string, map: UrlMap): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    let j = i;
    while (j < value.length && (/\s/.test(value[j]) || value[j] === ',')) j++;
    out += value.slice(i, j);
    i = j;
    if (i >= value.length) break;
    while (j < value.length && !/\s/.test(value[j])) j++;
    let url = value.slice(i, j);
    const trailing = /,+$/.exec(url)?.[0] ?? ''; // "a.png, b.png 2x": a trailing comma ends it
    url = url.slice(0, url.length - trailing.length);
    out += (map(url) ?? url) + trailing;
    i = j;
    if (trailing) continue;
    // The descriptors, up to the next comma outside parentheses.
    let depth = 0;
    while (j < value.length) {
      const c = value[j];
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      else if (c === ',' && depth === 0) break;
      j++;
    }
    out += value.slice(i, j);
    i = j;
  }
  return out;
}

/**
 * Rewrite every `url(...)` inside a chunk of CSS (inline style or <style>).
 */
export function rewriteCssUrls(css: string, map: UrlMap): string {
  return css.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (whole, quote, url) => {
    const p = map(url);
    return p ? `url(${quote}${p}${quote})` : whole;
  });
}

/**
 * Apply `map` to every image reference under `root`: <img src/srcset>, the
 * legacy `background` attribute, and `url(...)` in inline styles and <style>
 * blocks - the same places hasBlockedRemoteContent (mailContent.ts) looks.
 */
function rewriteImageUrls(root: ParentNode, map: UrlMap): void {
  for (const img of root.querySelectorAll('img')) {
    const src = map(img.getAttribute('src') ?? '');
    if (src) img.setAttribute('src', src);
    const srcset = img.getAttribute('srcset');
    if (srcset) {
      const rewritten = rewriteSrcset(srcset, map);
      if (rewritten !== srcset) img.setAttribute('srcset', rewritten);
    }
  }
  for (const el of root.querySelectorAll('[background]')) {
    const bg = map(el.getAttribute('background') ?? '');
    if (bg) el.setAttribute('background', bg);
  }
  for (const el of root.querySelectorAll('[style]')) {
    const style = el.getAttribute('style') ?? '';
    const rewritten = rewriteCssUrls(style, map);
    if (rewritten !== style) el.setAttribute('style', rewritten);
  }
  for (const styleEl of root.querySelectorAll('style')) {
    const text = styleEl.textContent ?? '';
    const rewritten = rewriteCssUrls(text, map);
    if (rewritten !== text) styleEl.textContent = rewritten;
  }
}

/**
 * Point every remote image reference at the image proxy. Only for an allowed
 * sender: the reading pane (parseMessageBody) and the composer (ComposeEditor,
 * a prefill whose source message's images were allowed) - the composer turns
 * them back with restoreRemoteImages before the HTML leaves it.
 */
export function proxifyRemoteImages(root: ParentNode): void {
  rewriteImageUrls(root, toProxyUrl);
}

/**
 * The reverse of proxifyRemoteImages: every image-proxy URL back to the
 * original remote URL, so a saved draft or a sent message never carries the
 * app's local address.
 */
export function restoreRemoteImages(root: ParentNode): void {
  rewriteImageUrls(root, fromProxyUrl);
}

/**
 * Keep an <img>'s declared width/height proportions. The frame's base rule `img
 * { max-width: 100%; height: auto }` (so a wide image shrinks to the pane
 * without distorting) beats the `height=` attribute, and `height: auto` then
 * follows the image's NATURAL ratio - which turns a 1x1 spacer.gif declared
 * width=337 height=20 into a 337px-tall gap, pushing table-based mail
 * (newsletters, alerts) apart. Pinning `aspect-ratio: W / H` (an explicit
 * ratio, no `auto`) makes `height: auto` honour the sender's declared box, and
 * still scales it down with max-width. Only plain numeric / px values; a
 * percentage or an inline-styled height/aspect-ratio is left alone (inline
 * style wins anyway).
 */
function pinDeclaredImageRatios(doc: Document) {
  const px = (v: string | null) => {
    const m = v?.trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
    return m ? parseFloat(m[1]) : 0;
  };
  for (const img of doc.querySelectorAll('img[width][height]')) {
    const w = px(img.getAttribute('width'));
    const h = px(img.getAttribute('height'));
    if (w <= 0 || h <= 0) continue;
    const style = img.getAttribute('style') ?? '';
    if (/(^|;)\s*aspect-ratio\s*:/i.test(style)) continue;
    img.setAttribute('style', `aspect-ratio: ${w} / ${h};${style}`);
  }
}

/**
 * The email <body>'s own background/layout as a CSS declaration string, to
 * replay on the document's body (we emit only the body's innerHTML, so a
 * background set on the email's <body> - via bgcolor= or an inline style -
 * would otherwise be dropped). bgcolor first so an explicit inline style wins.
 * `<` stripped so the value cannot break out of the <style> element it is
 * injected into; url(...) was already proxied on the element.
 */
export function emailBodyStyle(body: HTMLElement): string {
  const parts: string[] = [];
  const bg = body.getAttribute('bgcolor');
  if (bg) parts.push(`background-color: ${bg}`);
  const inline = body.getAttribute('style');
  if (inline) parts.push(inline);
  return parts.join('; ').replace(/</g, '');
}

/**
 * Parse an untrusted body with the browser's OWN HTML parser (not a regex - a
 * regex/parser differential is the classic "strip dangerous tags" bypass) and
 * harden it. DOMParser('text/html') is inert (runs no script, fetches nothing),
 * so it is safe to hand hostile input to. Strips <meta>/<link>/<base> -
 * defense-in-depth on top of the sandbox + CSP: <meta http-equiv="refresh"> is
 * the only automatic navigation a script-free document could do, and <link
 * rel="preconnect"/"dns-prefetch"> leaks a phone-home the CSP does not govern.
 * Rewrites remote images to the proxy (only when `allowRemote`), neutralises
 * anchor targets, drops hover titles, pins declared image ratios. The caller
 * emits `doc.head.innerHTML + doc.body.innerHTML`.
 */
export function parseMessageBody(bodyHtml: string, allowRemote: boolean): Document {
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html');
  doc.querySelectorAll('meta, link, base').forEach((el) => el.remove());
  if (allowRemote) proxifyRemoteImages(doc);
  // Neutralise anchor `target`s: in the sealed `sandbox=""` frame a _blank
  // click is a popup the sandbox blocks (no `allow-popups`), so it never
  // becomes a navigation and the main process never sees it - the link silently
  // does nothing. Removing `target` makes every link navigate the frame, which
  // the main process (electron/email-client.cjs) intercepts and hands to the OS
  // browser.
  doc.querySelectorAll('a[target]').forEach((a) => a.removeAttribute('target'));
  // No hover popups in a message. Newsletter builders stamp
  // `title="Alternate text"` (and the like) on images, cells and spans, which
  // the browser shows as a tooltip at the pointer; a link's target is shown in
  // the reading pane's status bar instead (app://link-hover). So drop every
  // `title` attribute and the SVG <title> elements that act the same way.
  doc.querySelectorAll('[title]').forEach((el) => el.removeAttribute('title'));
  doc.querySelectorAll('svg title').forEach((el) => el.remove());
  pinDeclaredImageRatios(doc);
  return doc;
}

/**
 * The Content-Security-Policy of a document showing a message body: no scripts
 * of any kind, and no remote content unless allowed - `img-src data:` blocks
 * tracking pixels; for an allowed sender the switch is the app's own origin
 * (the image proxy, see parseMessageBody). NEVER widened to `https:`, so the
 * document cannot reach an arbitrary host itself. `style-src 'unsafe-inline'`
 * is safe with scripts fully blocked (CSS cannot execute code) and is needed
 * because mail relies on inline styles. `inlineImages` adds the one route that
 * serves the message's own oversized inline images (inlineImages.ts) - that
 * exact path only, so a blocked sender's message still reaches nothing else.
 */
export function messageCsp(allowRemote: boolean, inlineImages = false): string {
  const img = ['img-src data:'];
  if (allowRemote) img.push(proxyOrigin());
  else if (inlineImages) img.push(`${proxyOrigin()}${INLINE_IMAGE_PATH}`);
  return [
    "default-src 'none'", // deny everything not explicitly re-allowed below
    "script-src 'none'", // no scripts of any kind
    "style-src 'unsafe-inline'", // inline styles only - no external stylesheets
    img.join(' '),
    'font-src data:', // inline fonts only
    "base-uri 'none'", // an email <base href> can't re-point relative URLs
    "form-action 'none'", // nowhere to submit a form to
    "frame-src 'none'", // no nested frames may load a source
    "object-src 'none'", // no plugins/embeds
  ].join('; ');
}
