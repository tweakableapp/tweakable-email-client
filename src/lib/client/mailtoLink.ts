// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailtoLink.ts - a `mailto:` link (RFC 6068) as the fields of a new message.
// The app is the user's default email app (tweakable.json `urlSchemes`), so a
// click on such a link in a browser or another app lands here
// (window.tweakable.onOpenUrls, +page.svelte openUrlsWithApp).
//
// `mailto:<to>?subject=...&cc=...&bcc=...&body=...`: the addresses before `?`
// and in `to=` / `cc=` / `bcc=` are comma-separated; every part is
// percent-encoded; a `+` stays a `+` (RFC 6068 - it is common in addresses).
// Unknown fields (`in-reply-to`, ...) are ignored. Everything is capped: the
// link comes from outside the app.
//==============================================================================

/**
 * The fields of a new message a `mailto:` link asks for.
 */
export type MailtoFields = {
  to: string[];
  cc: string[];
  /**
   * The link's Bcc addresses: the composer has no Bcc row, so the page leaves
   * them out (never into To / Cc, which every recipient sees).
   */
  bcc: string[];
  subject: string;
  /**
   * Plain text.
   */
  body: string;
};

/**
 * At most this many addresses per field.
 */
const MAX_ADDRESSES = 100;
/**
 * The longest address kept.
 */
const MAX_ADDRESS_LENGTH = 320;
/**
 * The longest subject kept.
 */
const MAX_SUBJECT_LENGTH = 1000;
/**
 * The longest body kept.
 */
const MAX_BODY_LENGTH = 100_000;

/**
 * Percent-decode one part; a malformed escape leaves the part as it is.
 */
function decodePart(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Comma-separated addresses: trimmed, empty ones and those with a control
 * character dropped, each capped.
 */
function addresses(decoded: string): string[] {
  return (
    decoded
      .split(',')
      .map((a) => a.trim())
      // eslint-disable-next-line no-control-regex
      .filter((a) => a && a.length <= MAX_ADDRESS_LENGTH && !/[\u0000-\u001f\u007f]/.test(a))
  );
}

/**
 * The fields of a `mailto:` link (the scheme in any case), or null when `link`
 * is not one.
 */
export function parseMailto(link: string): MailtoFields | null {
  if (typeof link !== 'string' || !/^mailto:/i.test(link)) return null;
  const rest = link.slice('mailto:'.length);
  const q = rest.indexOf('?');
  const head = q < 0 ? rest : rest.slice(0, q);
  const query = q < 0 ? '' : rest.slice(q + 1);
  const out: MailtoFields = {
    to: addresses(decodePart(head)),
    cc: [],
    bcc: [],
    subject: '',
    body: '',
  };
  let sawSubject = false;
  let sawBody = false;
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const name = decodePart(eq < 0 ? pair : pair.slice(0, eq))
      .trim()
      .toLowerCase();
    const value = decodePart(eq < 0 ? '' : pair.slice(eq + 1));
    if (name === 'to') out.to.push(...addresses(value));
    else if (name === 'cc') out.cc.push(...addresses(value));
    else if (name === 'bcc') out.bcc.push(...addresses(value));
    else if (name === 'subject' && !sawSubject) {
      sawSubject = true;
      // eslint-disable-next-line no-control-regex
      out.subject = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    } else if (name === 'body' && !sawBody) {
      sawBody = true;
      out.body = value.replace(/\r\n?/g, '\n');
    }
  }
  out.to = out.to.slice(0, MAX_ADDRESSES);
  out.cc = out.cc.slice(0, MAX_ADDRESSES);
  out.bcc = out.bcc.slice(0, MAX_ADDRESSES);
  out.subject = out.subject.slice(0, MAX_SUBJECT_LENGTH);
  out.body = out.body.slice(0, MAX_BODY_LENGTH);
  return out;
}
