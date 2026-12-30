// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mimeParse.ts - the read-side MIME layer (mailparser): a fetched header block
// -> the list columns, a full raw message -> its text / HTML bodies +
// attachment parts, and one part's bytes on demand.
//
// mailparser decodes RFC 2047 encoded-words, charsets, nested multiparts and
// transfer encodings, unflows `format=flowed` plain text, and rewrites the
// HTML's `cid:` inline images to self-contained `data:` URIs - so the reading
// pane's sealed frame and the compose editor (neither can resolve a `cid:`)
// show them.
//==============================================================================

import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';
import type { Translator } from '../../common/translator';

/**
 * One message's headers, ready to insert (see mailRepository.insertMessages).
 */
export interface NewMessage {
  uid: number;
  messageId: string;
  sender: string;
  recipient: string;
  recipients: string[];
  cc: string[];
  replyTo: string;
  subject: string;
  internalDate: number;
  sentDate: number;
  unread: boolean;
  flagged: boolean;
  sizeBytes: number;
  hasAttachments: boolean;
  /**
   * The receiving server authenticated the sender (dmarc=pass) - a rescue
   * input, not stored.
   */
  authenticated: boolean;
}

/**
 * A parsed body: the two forms + the attachment parts `[partIndex, filename,
 * mime, size]`.
 */
export interface ParsedBody {
  text: string;
  html: string;
  attachments: [number, string, string, number][];
}

/**
 * `Name <addr>` (or just the address) for every address of a header; groups
 * flattened.
 */
function addressList(value: AddressObject | AddressObject[] | undefined): string[] {
  if (!value) return [];
  const objects = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  const walk = (items: any[]) => {
    for (const a of items ?? []) {
      if (Array.isArray(a.group)) {
        walk(a.group);
        continue;
      }
      const email = String(a.address ?? '').trim();
      if (!email) continue;
      const name = String(a.name ?? '').trim();
      out.push(name ? `${name} <${email}>` : email);
    }
  };
  for (const o of objects) walk(o.value);
  return out;
}

/**
 * A Message-ID without its angle brackets (the form stored in
 * messages.message_id).
 */
export function bareMessageId(id: string | undefined | null): string {
  return String(id ?? '')
    .trim()
    .replace(/^<+/, '')
    .replace(/>+$/, '')
    .trim();
}

/**
 * Whether the receiving server's Authentication-Results (or ARC variant)
 * records a DMARC PASS - the anti-spoof gate for rescuing a trusted sender out
 * of Spam. DMARC ties the passing signature to the VISIBLE From, so a bare dkim
 * / spf pass is deliberately not enough; a missing header fails closed. Read
 * from the raw (unfolded) header bytes so every hop is seen.
 */
export function headerBlockAuthenticated(raw: Buffer | Uint8Array): boolean {
  const text = Buffer.from(raw).toString('latin1');
  const unfolded: string[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length) {
      unfolded[unfolded.length - 1] += ' ' + line.trim();
      continue;
    }
    // The header block ends at the first empty line.
    if (line === '') break;
    unfolded.push(line);
  }
  return unfolded.some((line) => {
    const lower = line.toLowerCase();
    return (
      (lower.startsWith('authentication-results:') ||
        lower.startsWith('arc-authentication-results:')) &&
      lower.includes('dmarc=pass')
    );
  });
}

function secs(d: Date | string | undefined | null): number {
  if (!d) return 0;
  const t = (d instanceof Date ? d : new Date(d)).getTime();
  return Number.isFinite(t) && t > 0 ? Math.floor(t / 1000) : 0;
}

/**
 * Parse a fetched header block into the list columns. `hasAttachments` here is
 * a guess from the top-level Content-Type (the sync overrides it with the exact
 * BODYSTRUCTURE answer). `tr` words the placeholder subject of unreadable
 * headers - stored with the row, so it stays in the language of the sync that
 * first wrote it.
 */
export async function parseHeaderBlock(raw: Buffer, tr: Translator): Promise<NewMessage> {
  let m: ParsedMail;
  try {
    m = await simpleParser(raw, {
      skipHtmlToText: true,
      skipTextToHtml: true,
      skipImageLinks: true,
    });
  } catch {
    return {
      uid: 0,
      messageId: '',
      sender: '',
      recipient: '',
      recipients: [],
      cc: [],
      replyTo: '',
      subject: tr.t(
        '(unreadable headers)',
        '(en-têtes illisibles)',
        '(unlesbare Kopfzeilen)',
        '(encabezados ilegibles)',
        '（読み取れないヘッダー）',
      ),
      internalDate: 0,
      sentDate: 0,
      unread: false,
      flagged: false,
      sizeBytes: 0,
      hasAttachments: false,
      authenticated: false,
    };
  }
  const recipients = addressList(m.to);
  const ct = String((m.headers.get('content-type') as any)?.value ?? '').toLowerCase();
  return {
    uid: 0,
    messageId: bareMessageId(m.messageId),
    sender: addressList(m.from)[0] ?? '',
    recipient: recipients[0] ?? '',
    recipients,
    cc: addressList(m.cc),
    replyTo: addressList(m.replyTo)[0] ?? '',
    subject: m.subject ?? '',
    internalDate: 0,
    sentDate: secs(m.date),
    unread: false,
    flagged: false,
    sizeBytes: 0,
    hasAttachments: [
      'multipart/mixed',
      'multipart/related',
      'multipart/report',
      'multipart/signed',
    ].includes(ct),
    authenticated: headerBlockAuthenticated(raw),
  };
}

/**
 * Does the server's parsed MIME tree (BODYSTRUCTURE, imapflow's shape) carry a
 * real attached file?
 * An explicit `attachment` disposition counts (even a text file), as does any
 * non-body part that is not an inline `cid:` image; the text/plain + text/html
 * body parts and inline images do not - so a multipart/mixed wrapping only an
 * alternative/related body shows no paperclip. An attached message
 * (message/rfc822) is one leaf, not recursed into.
 */
export function structureHasAttachment(node: any): boolean {
  if (!node) return false;
  const type = String(node.type ?? '').toLowerCase();
  if (type.startsWith('multipart/') && Array.isArray(node.childNodes)) {
    return node.childNodes.some(structureHasAttachment);
  }
  if (String(node.disposition ?? '').toLowerCase() === 'attachment') return true;
  const isTextBody = type === 'text/plain' || type === 'text/html';
  const inlineCid = !!node.id;
  return !isTextBody && !inlineCid;
}

/**
 * Keep an attachment name usable as a file name on every OS: no path
 * separators, no control characters, none of the characters Windows refuses in
 * a name (`<>:"|?*`).
 */
export function sanitizeFilename(name: string): string {
  const cleaned = Array.from(String(name ?? ''), (c) => {
    const code = c.charCodeAt(0);
    return code < 0x20 || code === 0x7f || '/\\<>:"|?*'.includes(c) ? '_' : c;
  }).join('');
  const trimmed = cleaned.trim().replace(/^\.+|\.+$/g, '');
  return trimmed || 'attachment';
}

async function parseFull(raw: Buffer | Uint8Array): Promise<ParsedMail> {
  return simpleParser(Buffer.from(raw));
}

/**
 * Is a parsed attachment a REAL file (not an inline cid: image that belongs to
 * the body)?
 */
function isRealAttachment(a: { contentDisposition?: string; contentId?: string; cid?: string }) {
  const explicit = String(a.contentDisposition ?? '').toLowerCase() === 'attachment';
  return explicit || !(a.contentId || a.cid);
}

/**
 * Parse a full raw message into its text body, its HTML body (cid: images
 * inlined as data: URIs) and its real attachment parts. `partIndex` is the
 * part's position in mailparser's attachment list
 * - the handle attachmentBytes() resolves later.
 */
export async function parseBody(raw: Buffer | Uint8Array): Promise<ParsedBody> {
  let m: ParsedMail;
  try {
    m = await parseFull(raw);
  } catch {
    return { text: '', html: '', attachments: [] };
  }
  const attachments: ParsedBody['attachments'] = [];
  m.attachments.forEach((a, i) => {
    if (!isRealAttachment(a)) return;
    const name = a.filename ? sanitizeFilename(a.filename) : `attachment-${i + 1}`;
    attachments.push([
      i,
      name,
      String(a.contentType || 'application/octet-stream').toLowerCase(),
      a.size ?? a.content?.length ?? 0,
    ]);
  });
  return {
    text: m.text ?? '',
    html: typeof m.html === 'string' ? m.html : '',
    attachments,
  };
}

/**
 * The decoded bytes of one attachment part of a raw message.
 */
export async function attachmentBytes(
  raw: Buffer | Uint8Array,
  partIndex: number,
): Promise<Buffer> {
  const m = await parseFull(raw);
  const part = m.attachments[Math.max(0, partIndex)];
  if (!part) throw new Error(`no attachment part ${partIndex}`);
  return part.content;
}

/**
 * The Message-ID of a raw message (bare, '' if absent).
 */
export function messageIdOf(raw: Buffer | Uint8Array): string {
  const text = Buffer.from(raw)
    .subarray(0, 64 * 1024)
    .toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  const head = end >= 0 ? text.slice(0, end) : text;
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const m = unfolded.match(/^message-id:\s*(.*)$/im);
  return m ? bareMessageId(m[1]) : '';
}
