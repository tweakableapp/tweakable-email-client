// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// imgproxy.ts - the remote-image proxy behind /api/imgproxy?u=<base64url(real
// url)>.
//
// The message body renders in a sealed `sandbox=""` iframe (opaque origin, no
// referrer). Many CDNs answer an image request from that context with 403 (it
// looks like a hotlink). So once the user has allowed a sender, the page
// rewrites each remote image URL to this proxy, which fetches the bytes
// SERVER-SIDE with browser-like headers (incl. a same-site Referer - the header
// that defeats the hotlink 403). A bot filter can refuse that very request (a
// Chrome User-Agent over Node's non-Chrome TLS handshake looks like a bot):
// with a 403, or with a 200 HTML challenge page in place of the image - both
// are retried once with an honest User-Agent. Only reachable for an allowed
// sender: an un-allowed message's images are never rewritten, and the frame's
// CSP lists only this proxy. Bytes never touch the database.
//
// Guards: http(s) only, no loopback / private / link-local host (an allowed
// sender must not turn it into a probe of the local network or a cloud metadata
// endpoint - a NAME resolving to a private IP is a known gap), a 25 MiB cap,
// and images only (an `image/*` label OR bytes that sniff as one - CDNs
// mislabel extensionless images as octet-stream).
//==============================================================================

import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { decodeDataUrl, inlineImage, inlineImageToken } from './inlineImages';
import type { ContextServer } from '../context';

const MAX_BYTES = 25 * 1024 * 1024;
/**
 * The first try's User-Agent: a browser's, so a CDN that refuses non-browser
 * image requests (hotlink protection) serves the image.
 */
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';

/**
 * The retry's User-Agent, after a 403: an honest one. A bot filter
 * (Cloudflare's, e.g. on kick.com) blocks the browser one because Node's TLS
 * handshake does not match Chrome's, and lets this one through.
 */
const APP_USER_AGENT = 'Mozilla/5.0 (compatible; TweakableEmailClient)';

export class ProxyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isBlockedHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (net.isIPv6(h)) {
    if (h === '::1' || h === '::') return true;
    const first = parseInt(h.split(':')[0] || '0', 16);
    // Unique-local fc00::/7, link-local fe80::/10, and IPv4-mapped addresses.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || h.startsWith('::ffff:');
  }
  return false;
}

/**
 * Best-effort image detection from the leading bytes.
 */
function sniffImage(b: Buffer): string | null {
  const starts = (sig: number[]) => sig.every((v, i) => b[i] === v);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  const head6 = b.subarray(0, 6).toString('latin1');
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif';
  if (
    b.length >= 12 &&
    b.subarray(0, 4).toString('latin1') === 'RIFF' &&
    b.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (starts([0x42, 0x4d])) return 'image/bmp';
  if (starts([0x00, 0x00, 0x01, 0x00])) return 'image/x-icon';
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = b.subarray(8, 12).toString('latin1');
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
    return null;
  }
  // SVG is text: accept it only when the root element shows up near the start.
  const text = b
    .subarray(0, 1024)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (
    (text.startsWith('<?xml') || text.startsWith('<svg') || text.startsWith('<!--')) &&
    text.includes('<svg')
  ) {
    return 'image/svg+xml';
  }
  return null;
}

/**
 * A file extension (no dot) for an image MIME type.
 */
function extForMime(mime: string): string {
  return (
    {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'image/bmp': 'bmp',
      'image/x-icon': 'ico',
      'image/vnd.microsoft.icon': 'ico',
      'image/avif': 'avif',
      'image/heic': 'heic',
      'image/heif': 'heic',
      'image/svg+xml': 'svg',
      'image/tiff': 'tiff',
    }[mime] ?? 'img'
  );
}

/**
 * One GET of a remote image with browser-like headers and the given
 * User-Agent. Throws a ProxyError when the request itself fails (DNS, TLS,
 * timeout); any HTTP status is returned.
 */
async function request(url: URL, userAgent: string): Promise<Response> {
  try {
    return await fetch(url, {
      headers: {
        'user-agent': userAgent,
        accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        referer: `${url.protocol}//${url.host}/`,
        'sec-fetch-dest': 'image',
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-site': 'same-origin',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e: any) {
    throw new ProxyError(502, `fetch failed for ${url}: ${e?.cause?.message ?? e?.message ?? e}`);
  }
}

/**
 * Whether a response is an HTML page - for an image URL, a bot filter's
 * challenge page served with a 200 (a CDN's "Client Challenge" page in place
 * of a newsletter's logo).
 */
function isHtml(res: Response): boolean {
  return /^text\/html\b/i.test(res.headers.get('content-type') ?? '');
}

/**
 * Fetch one remote image server-side: [bytes, the image MIME type]. Throws a
 * ProxyError. A 403, or an HTML page in place of the image, is retried once
 * with an honest User-Agent (see APP_USER_AGENT).
 */
export async function fetchImage(target: string): Promise<[Buffer, string]> {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    throw new ProxyError(400, `bad url: ${target}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProxyError(400, `refused scheme: ${url.protocol}`);
  }
  if (isBlockedHost(url.hostname)) throw new ProxyError(403, `blocked host: ${url.hostname}`);
  let res = await request(url, BROWSER_USER_AGENT);
  if (res.status === 403 || isHtml(res)) {
    await res.body?.cancel();
    res = await request(url, APP_USER_AGENT);
  }
  // A redirect could land on a private host: check the final URL too.
  try {
    if (res.url && isBlockedHost(new URL(res.url).hostname))
      throw new ProxyError(403, 'blocked redirect');
  } catch (e) {
    if (e instanceof ProxyError) throw e;
  }
  if (!res.ok) throw new ProxyError(res.status, `upstream ${res.status} for ${url}`);
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        await reader.cancel();
        throw new ProxyError(413, `image too large at ${url}`);
      }
      chunks.push(value);
    }
  }
  const bytes = Buffer.concat(chunks);
  const label = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const type = label.startsWith('image/') ? label : sniffImage(bytes);
  if (!type) throw new ProxyError(415, `not an image (${label || 'no type'}) at ${url}`);
  return [bytes, type];
}

/**
 * The real URL behind a proxy URL's `u=` parameter (base64url).
 */
export function decodeProxyTarget(u: string | null): string {
  if (!u) throw new ProxyError(400, 'missing u= param');
  try {
    return Buffer.from(u, 'base64url').toString('utf8');
  } catch {
    throw new ProxyError(400, 'bad base64');
  }
}

/**
 * The bytes + a suggested file name of an image the user right-clicked in the
 * message frame: a `data:` URI, an oversized inline image's short URL
 * (/api/inline-image?t=..., see inlineImages.ts), a proxy URL
 * (/api/imgproxy?u=...), or a plain http(s) URL. `context` words the error the
 * user sees.
 */
export async function decodeImageSource(
  context: Pick<ContextServer, 't'>,
  src: string,
): Promise<[Buffer, string]> {
  if (src.startsWith('data:')) {
    const [bytes, mime] = decodeDataUrl(src);
    return [bytes, `image.${extForMime(mime)}`];
  }
  const inlineToken = inlineImageToken(src);
  if (inlineToken !== null) {
    const image = inlineImage(inlineToken);
    if (!image)
      throw new Error(
        context.t(
          'The image is no longer available: open the message again.',
          "L'image n'est plus disponible : rouvrez le message.",
        ),
      );
    return [image.bytes, `image.${extForMime(image.type)}`];
  }
  let target = src;
  try {
    const u = new URL(src);
    if (u.pathname.endsWith('/api/imgproxy')) target = decodeProxyTarget(u.searchParams.get('u'));
  } catch {
    throw new Error(`bad image url: ${src}`);
  }
  const [bytes, type] = await fetchImage(target);
  const ext = extForMime(type);
  let name: string;
  try {
    name = decodeURIComponent(new URL(target).pathname.split('/').pop() ?? '');
  } catch {
    name = '';
  }
  const safe = name.replace(/[/\\]/g, '_');
  return [bytes, safe ? (safe.includes('.') ? safe : `${safe}.${ext}`) : `image.${ext}`];
}

/**
 * Images fetched for a "Save image" while its save dialog is up (token ->
 * bytes), so the page can ask where to save without the bytes ever riding
 * through it. Short-lived.
 */
const pending = new Map<string, { bytes: Buffer; at: number }>();

export function stashImage(bytes: Buffer): string {
  const now = Date.now();
  for (const [k, v] of pending) if (now - v.at > 10 * 60_000) pending.delete(k);
  const token = randomBytes(12).toString('hex');
  pending.set(token, { bytes, at: now });
  return token;
}

export function takeImage(token: string): Buffer {
  const p = pending.get(token);
  if (!p) throw new Error('the image is no longer available - try again');
  pending.delete(token);
  return p.bytes;
}
