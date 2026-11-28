// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mimeBuild.ts - the wire form of an outgoing message (the write-side
// counterpart to mimeParse.ts), via nodemailer's MailComposer. The same bytes
// go to the SMTP submission, to the Sent copy and to a draft APPEND (CRLF line
// endings).
//
// Inline images arrive from the composer as `data:` URIs in the body HTML.
// Outlook does not render `data:` images, so each one is rewritten to a `cid:`
// reference carried as a multipart/related part.
// MailComposer then builds exactly the tree other clients expect:
//   multipart/mixed (only with real attachments)
//     multipart/alternative
//     text/plain              (derived from the HTML)
//     multipart/related       (only with inline images)
//     text/html
//     image (inline, cid) x N
//     attachment x N
//==============================================================================

import MailComposer from 'nodemailer/lib/mail-composer';

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  content: Buffer;
}

interface InlineImage {
  cid: string;
  contentType: string;
  content: Buffer;
}

/**
 * Decode `data:<mime>;base64,<data>` into [mime, bytes]; anything else -> null.
 */
function parseDataUri(uri: string): [string, Buffer] | null {
  if (!uri.startsWith('data:')) return null;
  const comma = uri.indexOf(',');
  if (comma < 0) return null;
  const meta = uri.slice(5, comma);
  if (!meta.includes('base64')) return null;
  const mime = meta.split(';')[0].trim();
  if (!mime) return null;
  try {
    return [mime, Buffer.from(uri.slice(comma + 1).trim(), 'base64')];
  } catch {
    return null;
  }
}

/**
 * Replace every `data:image/...;base64,...` URI in the HTML with a `cid:`
 * reference, returning the rewritten HTML and the inline parts those cids point
 * at. An unparseable data URI is left as is.
 */
export function extractInlineImages(html: string): { html: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  const out = html.replace(/data:image\/[^"'\s>)]*/g, (uri) => {
    const parsed = parseDataUri(uri);
    if (!parsed) return uri;
    const cid = `img${images.length}@tweakable.local`;
    images.push({ cid, contentType: parsed[0], content: parsed[1] });
    return `cid:${cid}`;
  });
  return { html: out, images };
}

const BLOCK_TAGS = new Set([
  'br',
  'p',
  'div',
  'li',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
]);

/**
 * A minimal plain-text alternative from the HTML: block tags become newlines,
 * every other tag is dropped, the few entities the composer emits are decoded,
 * blank-line runs collapsed. A readable fallback for a client that prefers
 * text/plain - the HTML part stays the real content.
 */
export function htmlToText(html: string): string {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const c = html[i];
    if (c === '<') {
      const end = html.indexOf('>', i + 1);
      const tag = html.slice(i + 1, end < 0 ? html.length : end);
      const name = (tag.replace(/^\//, '').match(/^[a-zA-Z0-9]+/)?.[0] ?? '').toLowerCase();
      if (BLOCK_TAGS.has(name)) out += '\n';
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    out += c;
    i++;
  }
  out = out
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  const lines: string[] = [];
  let blank = 0;
  for (const raw of out.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (line === '') {
      blank++;
      if (blank > 1) continue;
    } else blank = 0;
    lines.push(line);
  }
  return lines.join('\n').trim();
}

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  json: 'application/json',
  xml: 'application/xml',
  zip: 'application/zip',
  gz: 'application/gzip',
  gzip: 'application/gzip',
  tar: 'application/x-tar',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
};

/**
 * An attachment's Content-Type from its file extension
 * (application/octet-stream by default).
 */
export function guessContentType(filename: string): string {
  const ext = (filename.split('.').pop() ?? '').toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * Build the full message bytes. `to` / `cc` are bare addresses (a Cc-only
 * message is valid; an empty list emits no header). `bodyHtml` is the
 * composer's HTML.
 */
export async function buildMessage(opts: {
  fromName: string;
  fromEmail: string;
  to: string[];
  cc: string[];
  subject: string;
  bodyHtml: string;
  attachments: OutgoingAttachment[];
}): Promise<Buffer> {
  const { html, images } = extractInlineImages(opts.bodyHtml);
  const composer = new MailComposer({
    from: opts.fromName ? { name: opts.fromName, address: opts.fromEmail } : opts.fromEmail,
    ...(opts.to.length ? { to: opts.to } : {}),
    ...(opts.cc.length ? { cc: opts.cc } : {}),
    subject: opts.subject,
    text: htmlToText(html),
    html,
    attachments: [
      ...images.map((img, i) => ({
        cid: img.cid,
        content: img.content,
        contentType: img.contentType,
        contentDisposition: 'inline' as const,
        filename: `image${i + 1}.${img.contentType.split('/')[1] ?? 'img'}`,
      })),
      ...opts.attachments.map((a) => ({
        filename: a.filename,
        content: a.content,
        contentType: a.contentType,
      })),
    ],
  });
  return new Promise((resolve, reject) => {
    composer.compile().build((err: Error | null, message: Buffer) => {
      if (err) reject(new Error(`failed to build the message: ${err.message}`));
      else resolve(message);
    });
  });
}
