// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// replyPrefill.ts - what the compose window opens with for Continue-draft,
// Reply, Reply to all and Forward. All four hand the compose window a prefill
// (the main process only stows / forwards it - see openComposePrefill in
// +page.svelte); they differ only in the recipients, the subject prefix, the
// quoted body and the window title (the `mode`). The message passed in is the
// full, body-loaded one: the page downloads the body first (ensureBody), since
// it is quoted.
//==============================================================================

import type { Context } from '$lib/common/context.svelte';
import { parseAddr } from './mailContent';
import type { Message, TreeAccount } from './mailTypes';

export type ComposePrefill = {
  mode?: 'reply' | 'replyAll' | 'forward';
  accountId: number;
  fromEmail: string;
  to: string[];
  cc: string[];
  subject: string;
  bodyHtml: string;
  attachments?: { path: string; name: string; size: number }[];
  /**
   * The draft a save replaces (Continue-draft), or null for a new message.
   */
  sourceId: number | null;
  /**
   * The source message's remote images are allowed (its sender's rule, as in
   * the reading pane): the composer shows them through the image proxy. Set by
   * the page (+page.svelte), not here.
   */
  remoteImages?: boolean;
};

/**
 * A fuller date for the attribution / forwarded header (adds the year),
 * still 24h.
 */
const dateFmtFull = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function formatDateFull(secs: number): string {
  return dateFmtFull.format(new Date(secs * 1000));
}

/**
 * Plain text -> HTML for the (HTML) composer: escape the markup and keep line
 * breaks, so it reads as written instead of one run-on line.
 */
export function textToHtml(text: string): string {
  if (!text.trim()) return '';
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc.replace(/\r?\n/g, '<br>');
}

/**
 * A message's body as HTML for the composer: the HTML alternative if it has one
 * (a draft we wrote normally does), else its escaped plain text with the line
 * breaks kept, so it lands in the (HTML) editor readable rather than as one
 * run-on line.
 */
function bodyAsHtml(m: Message): string {
  if (m.bodyHtml.trim()) return m.bodyHtml;
  return textToHtml(m.body ?? '');
}

/**
 * Escape text for safe insertion into the quoted-body HTML.
 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * The bare email of an address string ("Name <a@b>" -> "a@b"), lowercased -
 * the key reply-all dedups and self-excludes on.
 */
function addrEmail(s: string): string {
  return parseAddr(s).email.trim().toLowerCase();
}

/**
 * "Name <email>" (or the bare address) for the sender of a message.
 */
function addrLabel(s: string): string {
  const a = parseAddr(s);
  return a.name ? `${a.name} <${a.email}>` : a.email;
}

/**
 * What the reading pane shows as "to": the address of OUR account that this
 * message was delivered to - never the raw To: header. A message's To: can be
 * a mailing-list address, or another recipient entirely (we received it by Cc
 * or Bcc), so showing it verbatim can name an address that isn't ours at all.
 * Instead we pick whichever of the account's own identities actually appears
 * in the message's To/Cc, and fall back to the account's default identity (or
 * its username) when none does - so the "to" always names our account.
 */
export function accountRecipient(m: Message, acc: TreeAccount | undefined): string {
  const ids = acc?.identities ?? [];
  // Map lowercased identity address -> the address exactly as configured in
  // account settings, so the "to" is displayed the way the user wrote it -
  // never the (possibly upper-cased) form the sender put in the To: header.
  const mine = new Map(
    ids
      .map((i) => i.email.trim())
      .filter(Boolean)
      .map((e) => [e.toLowerCase(), e]),
  );
  for (const s of [...m.recipients, ...m.cc]) {
    const e = addrEmail(s);
    const configured = e && mine.get(e);
    if (configured) return configured;
  }
  const def = ids.find((i) => i.isDefault) ?? ids[0];
  return def?.email || acc?.username || m.recipient;
}

/**
 * Where a reply is addressed: the message's Reply-To if it set one, else its
 * sender.
 */
function replyTarget(m: Message): string {
  return m.replyTo.trim() ? m.replyTo : m.sender;
}

/**
 * Dedupe a list of address strings by email, dropping any whose email is in
 * `exclude` (self, or the addresses already placed in To). Emits the BARE
 * address (no display name): the recipient inputs, the compose page's Send gate
 * (EMAIL_RE) and the SMTP envelope (`smtpClient.ts` RCPT TO) all expect bare
 * addresses, so a "Name <email>" here would leave Send disabled and break
 * submission.
 */
function dedupeAddrs(list: string[], exclude: Set<string>): string[] {
  const seen = new Set(exclude);
  const out: string[] = [];
  for (const s of list) {
    const e = addrEmail(s);
    if (!e || seen.has(e)) continue;
    seen.add(e);
    out.push(parseAddr(s).email.trim());
  }
  return out;
}

/**
 * The composer body for a reply: a blank line to type into, the attribution
 * line, then the original quoted in an indented blockquote.
 */
function replyBodyHtml(context: Context, m: Message): string {
  const attribution = context.t(
    `On ${formatDateFull(m.sentDate || m.internalDate)}, ${addrLabel(m.sender)} wrote:`,
    `Le ${formatDateFull(m.sentDate || m.internalDate)}, ${addrLabel(m.sender)} a écrit :`,
  );
  return (
    '<p><br></p>' +
    `<p>${escapeHtml(attribution)}</p>` +
    '<blockquote style="margin:0 0 0 0.8ex;border-left:2px solid #ccc;padding-left:1ex;">' +
    bodyAsHtml(m) +
    '</blockquote>'
  );
}

/**
 * The composer body for a forward: a blank line to type into, the forwarded
 * header block (From / Date / Subject / To), then the original body.
 */
function forwardBodyHtml(context: Context, m: Message): string {
  const rows = [
    context.t('---------- Forwarded message ----------', '---------- Message transféré ----------'),
    `${context.t('From', 'De')}: ${addrLabel(m.sender)}`,
    `${context.t('Date', 'Date')}: ${formatDateFull(m.sentDate || m.internalDate)}`,
    `${context.t('Subject', 'Objet')}: ${m.subject}`,
    `${context.t('To', 'À')}: ${m.recipients.join(', ')}`,
  ];
  const header = rows.map((r) => `<div>${escapeHtml(r)}</div>`).join('');
  return `<p><br></p>${header}<p><br></p>${bodyAsHtml(m)}`;
}

/**
 * Add the "Re: " / "Fwd: " prefix unless the subject already carries it
 * (case-insensitive, so a thread does not grow "Re: Re: Re:").
 */
function prefixedSubject(subject: string, prefix: string, has: RegExp): string {
  const s = subject ?? '';
  return has.test(s.trim()) ? s : `${prefix}${s}`;
}

/**
 * Reopen a saved draft: its fields as stored, replaced (not duplicated) on
 * save.
 */
export function draftPrefill(m: Message): ComposePrefill {
  return {
    accountId: m.accountId,
    fromEmail: parseAddr(m.sender).email,
    to: m.recipients,
    cc: m.cc,
    subject: m.subject,
    // The stored HTML already has its cid: inline images rewritten to data:
    // (the backend's parser does that), so it drops straight into the composer.
    bodyHtml: bodyAsHtml(m),
    sourceId: m.id,
  };
}

/**
 * Reply (all = false) or Reply to all (all = true). From = the account's own
 * address this message was DELIVERED to (accountRecipient - the identity that
 * was in To/Cc, else the account's default), so a reply goes out from the
 * address the sender used, not the account's global default. Reply-all keeps
 * the original To addresses in To and the original Cc in Cc, both without our
 * own addresses (every identity of the account).
 */
export function replyPrefill(
  context: Context,
  m: Message,
  acc: TreeAccount | undefined,
  all: boolean,
): ComposePrefill {
  const self = new Set((acc?.identities ?? []).map((i) => i.email.trim().toLowerCase()));
  const to = all
    ? dedupeAddrs([replyTarget(m), ...m.recipients], self)
    : [parseAddr(replyTarget(m)).email.trim()]; // bare address (see dedupeAddrs)
  const cc = all ? dedupeAddrs(m.cc, new Set([...self, ...to.map(addrEmail)])) : [];
  return {
    mode: all ? 'replyAll' : 'reply',
    accountId: m.accountId,
    fromEmail: addrEmail(accountRecipient(m, acc)),
    to,
    cc,
    subject: prefixedSubject(m.subject, 'Re: ', /^re\s?:/i),
    bodyHtml: replyBodyHtml(context, m),
    sourceId: null,
  };
}

/**
 * Forward: empty recipients, the forwarded body, and the original attachments
 * re-attached (the page asks the backend for them - forward_attachments). From
 * = the address this message was delivered to, same as reply.
 */
export function forwardPrefill(
  context: Context,
  m: Message,
  acc: TreeAccount | undefined,
  attachments: { path: string; name: string; size: number }[],
): ComposePrefill {
  return {
    mode: 'forward',
    accountId: m.accountId,
    fromEmail: addrEmail(accountRecipient(m, acc)),
    to: [],
    cc: [],
    subject: prefixedSubject(m.subject, context.t('Fwd: ', 'Tr: '), /^(fwd?|tr)\s?:/i),
    bodyHtml: forwardBodyHtml(context, m),
    attachments,
    sourceId: null,
  };
}

/**
 * "Reply to all" only makes sense when the message went to more than one
 * recipient (To + Cc together) - otherwise it is identical to a plain Reply,
 * so the button / menu entry is hidden.
 */
export function replyAllMakesSense(m: Message): boolean {
  return m.recipients.length + m.cc.length > 1;
}
