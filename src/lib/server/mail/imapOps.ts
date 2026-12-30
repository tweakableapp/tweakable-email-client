// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// imapOps.ts - what to do with an open IMAP session: the folder passes, the
// fetches and the writes.
//
//  - Headers now, body on open: a folder pass fetches only what the list shows
//    (uid, flags, INTERNALDATE, size, BODYSTRUCTURE and the header block); a
//    message's full BODY[] is fetched the first time it is opened (fetchRaw)
//    and cached in messages.raw.
//  - Tree-role folders only: every folder is listed and stored with its
//    detected role, but only the ones backing a folder-pane role are fetched. A
//    folder mapping to no role - a custom Gmail label, and crucially
//    [Gmail]/All Mail - is never fetched (All Mail would duplicate the whole
//    account).
//  - Whole folder, the baseline sync tier (a full UID FLAGS scan + local diff),
//    plus the CONDSTORE + LIST-STATUS cheap poll that skips unchanged folders
//    (folderStatuses).
//  - Narrow, deliberate writes: \Seen, moves, deletes, emptying, APPENDs. UID
//    forms throughout, so an expunge racing in from elsewhere cannot shift a
//    sequence number onto the wrong message.
//
// Folder paths are imapflow's DECODED paths (UTF-8, e.g. "Envoyés"); imapflow
// encodes them back to modified UTF-7 on the wire. A `tr` argument (the
// request's context) words the errors the user sees in their language.
//==============================================================================

import type { ImapFlow } from 'imapflow';
import type { Translator } from '../../common/translator';
import { parseHeaderBlock, structureHasAttachment, type NewMessage } from './mimeParse';

/**
 * A mailbox as LIST reported it, with the role the folder pane groups by.
 */
export interface FolderRow {
  /**
   * imapflow's decoded path - what every command takes.
   */
  name: string;
  role: string;
  /**
   * The role came from INBOX / a SPECIAL-USE / XLIST attribute, not a name
   * guess.
   */
  specialUse: boolean;
}

/**
 * What one folder pass found.
 */
export interface FolderSync {
  uidValidity: number;
  uidNext: number;
  /**
   * The server changed UIDVALIDITY: every stored uid of the folder is
   * meaningless now.
   */
  uidValidityChanged: boolean;
  /**
   * [uid, unread, flagged] for every message the folder holds.
   */
  window: [number, boolean, boolean][];
  /**
   * The messages not already stored, headers parsed.
   */
  newMessages: NewMessage[];
  /**
   * Stopped part-way (the sync's Stop button): `window` is complete, but
   * `newMessages` holds only the headers fetched before the stop - the next
   * sync fetches the rest.
   */
  partial?: boolean;
}

/**
 * The LIST-STATUS pre-pass for one mailbox (the cheap poll).
 */
export interface FolderStatus {
  uidValidity: number;
  /**
   * A decimal string: MODSEQ is 64-bit, a JS number would round it (and crash
   * node:sqlite).
   */
  highestModSeq: string;
  messages: number;
}

/**
 * Map a mailbox onto one of the pane's roles, or '' when it maps to none. INBOX
 * is fixed by the protocol, then the server's own SPECIAL-USE / XLIST attribute
 * is authoritative, and only failing both is the name guessed. `attrs` are
 * lowercased, without the leading backslash.
 */
export function detectRole(name: string, delimiter: string, attrs: string[]): [string, boolean] {
  if (name.toUpperCase() === 'INBOX') return ['inbox', true];
  for (const attr of attrs) {
    // NOT `\All` ("every message of the account in one virtual mailbox" -
    // Gmail's All Mail). Only `\Archive` maps to "backup"; on Gmail that role
    // is only ever the user's own "Backup" label.
    const role = {
      sent: 'sent',
      drafts: 'drafts',
      junk: 'spam',
      spam: 'spam',
      trash: 'trash',
      archive: 'backup',
    }[attr];
    if (role) return [role, true];
  }
  // The last path segment only: "[Gmail]/Sent Mail" must match on "Sent Mail".
  const parts = delimiter ? name.split(delimiter) : [name];
  const leaf = (parts[parts.length - 1] ?? name).toLowerCase().trim();
  const NEEDLES: [string, string[]][] = [
    ['sent', ['sent', 'sent mail', 'sent items', 'envoyes', 'envoyés', 'éléments envoyés']],
    ['drafts', ['drafts', 'draft', 'brouillons']],
    [
      'spam',
      [
        'spam',
        'junk',
        'bulk mail',
        'pourriels',
        'indesirables',
        'indésirables',
        'courrier indésirable',
      ],
    ],
    ['trash', ['trash', 'deleted', 'deleted items', 'corbeille', 'éléments supprimés']],
    ['backup', ['backup', 'archive', 'archives', 'archived']],
  ];
  for (const [role, needles] of NEEDLES) {
    if (needles.includes(leaf)) return [role, false];
  }
  return ['', false];
}

/**
 * Every selectable mailbox of the account, with a detected role. One LIST round
 * trip.
 */
export async function listFolders(client: ImapFlow): Promise<FolderRow[]> {
  const entries = await client.list();
  const out: FolderRow[] = [];
  for (const e of entries) {
    const flags = [...(e.flags ?? [])].map((f) => f.replace(/^\\/, '').toLowerCase());
    if (flags.includes('noselect') || flags.includes('nonexistent')) continue;
    // imapflow folds a SPECIAL-USE attribute into `specialUse` too (and may
    // have moved it out of `flags` for XLIST's \Inbox) - only an
    // EXTENSION-sourced one is authoritative, never its own name guess (we keep
    // ours, above).
    if (e.specialUse && e.specialUseSource === 'extension') {
      flags.push(e.specialUse.replace(/^\\/, '').toLowerCase());
    }
    const [role, specialUse] = detectRole(e.path, e.delimiter, flags);
    out.push({ name: e.path, role, specialUse });
  }
  return out;
}

/**
 * One round trip: LIST "" "*" RETURN (STATUS (UIDVALIDITY HIGHESTMODSEQ
 * MESSAGES)). Only call it when the server has CONDSTORE + LIST-STATUS
 * (imapClient.supportsCondstorePoll). A folder missing from the map just takes
 * the full pass - a miss costs efficiency, never correctness.
 */
export async function folderStatuses(client: ImapFlow): Promise<Map<string, FolderStatus>> {
  const entries = await client.list({
    statusQuery: { uidValidity: true, highestModseq: true, messages: true },
  });
  const out = new Map<string, FolderStatus>();
  for (const e of entries) {
    if (!e.status) continue;
    out.set(e.path, {
      uidValidity: Number(e.status.uidValidity ?? 0),
      highestModSeq: String(e.status.highestModseq ?? 0),
      messages: Number(e.status.messages ?? 0),
    });
  }
  return out;
}

const isSeen = (flags: Set<string> | undefined) => !!flags?.has('\\Seen');
const isFlagged = (flags: Set<string> | undefined) => !!flags?.has('\\Flagged');

function secs(d: Date | string | undefined): number {
  if (!d) return 0;
  const t = (d instanceof Date ? d : new Date(d)).getTime();
  return Number.isFinite(t) && t > 0 ? Math.floor(t / 1000) : 0;
}

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Sync every message of `mailbox`: SELECT (UIDVALIDITY / UIDNEXT / EXISTS), one
 * cheap `FETCH 1:* (UID FLAGS)` over the whole folder (expunge detection +
 * current flags), then the full header fetch for only the uids not already
 * stored.
 */
export async function syncFolder(
  client: ImapFlow,
  mailbox: string,
  knownUidValidity: number,
  knownUids: Set<number>,
  tr: Translator,
  signal?: AbortSignal,
): Promise<FolderSync> {
  const box = await client.mailboxOpen(mailbox);
  const uidValidity = Number(box.uidValidity ?? 0);
  const uidNext = Number(box.uidNext ?? 0);
  const uidValidityChanged = knownUidValidity !== 0 && knownUidValidity !== uidValidity;
  const known = uidValidityChanged ? new Set<number>() : knownUids;
  if (!box.exists) {
    return { uidValidity, uidNext, uidValidityChanged, window: [], newMessages: [] };
  }
  const window: [number, boolean, boolean][] = [];
  for (const f of await client.fetchAll('1:*', { uid: true, flags: true })) {
    if (f.uid) window.push([f.uid, !isSeen(f.flags), isFlagged(f.flags)]);
  }
  const wanted = window.map(([uid]) => uid).filter((uid) => !known.has(uid));
  const newMessages: NewMessage[] = [];
  for (const chunk of chunks(wanted, 50)) {
    let fetched;
    try {
      fetched = await client.fetchAll(
        chunk.join(','),
        {
          uid: true,
          flags: true,
          internalDate: true,
          size: true,
          bodyStructure: true,
          headers: true,
        },
        { uid: true },
      );
    } catch (e) {
      // Stopped mid-folder: hand back what was fetched (the window is whole).
      if (signal?.aborted) {
        return { uidValidity, uidNext, uidValidityChanged, window, newMessages, partial: true };
      }
      throw e;
    }
    for (const f of fetched) {
      if (!f.uid) continue;
      const row = await parseHeaderBlock(f.headers ?? Buffer.alloc(0), tr);
      row.uid = f.uid;
      row.unread = !isSeen(f.flags);
      row.flagged = isFlagged(f.flags);
      row.sizeBytes = f.size ?? 0;
      // The exact attachment flag from the server's MIME tree, overriding the
      // header-only guess.
      if (f.bodyStructure) row.hasAttachments = structureHasAttachment(f.bodyStructure);
      // INTERNALDATE is the sort key: the Date: header is written by the sender
      // and may be skewed, spoofed or missing. Fall back to it only when the
      // server gives nothing.
      row.internalDate = secs(f.internalDate) || row.sentDate;
      newMessages.push(row);
    }
  }
  return { uidValidity, uidNext, uidValidityChanged, window, newMessages };
}

function checkUid(uid: number, tr: Translator) {
  if (!(uid > 0))
    throw new Error(
      tr.t(
        `invalid uid ${uid}`,
        `UID non valide : ${uid}`,
        `ungültige UID: ${uid}`,
        `UID no válido: ${uid}`,
        `無効なUID：${uid}`,
      ),
    );
}

/**
 * The error of an IMAP command (MOVE, APPEND) the server did not carry out on
 * `mailbox`.
 */
function commandFailed(tr: Translator, command: string, mailbox: string): Error {
  return new Error(
    tr.t(
      `${command} to ${mailbox} failed`,
      `échec de ${command} vers ${mailbox}`,
      `${command} in ${mailbox} fehlgeschlagen`,
      `falló ${command} hacia ${mailbox}`,
      `${mailbox}への${command}に失敗しました`,
    ),
  );
}

/**
 * Set or clear \Seen on ONE message (the state to end up in, not a toggle:
 * +FLAGS / -FLAGS are absolute, so a flag changed by another client is
 * corrected rather than fought).
 */
export async function storeSeen(
  client: ImapFlow,
  mailbox: string,
  uid: number,
  seen: boolean,
  tr: Translator,
): Promise<void> {
  checkUid(uid, tr);
  await client.mailboxOpen(mailbox);
  const ok = seen
    ? await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
    : await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true });
  if (!ok)
    throw new Error(
      tr.t(
        'the server did not apply the flag change',
        "le serveur n'a pas appliqué le changement d'indicateur",
        'der Server hat die Änderung der Markierung nicht übernommen',
        'el servidor no aplicó el cambio de marca',
        'サーバーがフラグの変更を適用しませんでした',
      ),
    );
}

/**
 * Mark every message of a mailbox \Seen ("Mark all as read"). Returns how many
 * it held.
 */
export async function markAllSeen(client: ImapFlow, mailbox: string): Promise<number> {
  const box = await client.mailboxOpen(mailbox);
  if (!box.exists) return 0;
  await client.messageFlagsAdd('1:*', ['\\Seen']);
  return box.exists;
}

/**
 * Move one message to another mailbox (MOVE, or COPY + \Deleted + EXPUNGE where
 * unsupported).
 */
export async function moveMessage(
  client: ImapFlow,
  srcMailbox: string,
  uid: number,
  destMailbox: string,
  tr: Translator,
): Promise<void> {
  checkUid(uid, tr);
  await client.mailboxOpen(srcMailbox);
  const r = await client.messageMove(String(uid), destMailbox, { uid: true });
  if (!r) throw commandFailed(tr, 'MOVE', destMailbox);
}

/**
 * Permanently delete one message (\Deleted + UID EXPUNGE, plain EXPUNGE without
 * UIDPLUS).
 */
export async function deleteMessage(
  client: ImapFlow,
  mailbox: string,
  uid: number,
  tr: Translator,
): Promise<void> {
  checkUid(uid, tr);
  await client.mailboxOpen(mailbox);
  const ok = await client.messageDelete(String(uid), { uid: true });
  if (!ok)
    throw new Error(
      tr.t(
        'the server refused the delete',
        'le serveur a refusé la suppression',
        'der Server hat das Löschen abgelehnt',
        'el servidor rechazó la eliminación',
        'サーバーが削除を拒否しました',
      ),
    );
}

/**
 * Empty a mailbox permanently ("Delete all" on Trash / Spam). Returns how many
 * it deleted.
 * Two commands whatever the size, not one per message: IMAP has no "empty
 * folder" command (DELETE + CREATE would lose the folder's SPECIAL-USE role),
 * so it is `STORE 1:* +FLAGS (\Deleted)` + `EXPUNGE`. The time it takes is
 * the server's own expunge (slow on Gmail for a big folder), which the page
 * never waits on: "Delete all" is queued in the background (opQueue).
 */
export async function emptyMailbox(
  client: ImapFlow,
  mailbox: string,
  tr: Translator,
): Promise<number> {
  const box = await client.mailboxOpen(mailbox);
  // Read the count first: imapflow updates `box` live, so after the expunge it
  // says 0.
  const count = box.exists;
  if (!count) return 0;
  const ok = await client.messageDelete('1:*');
  if (!ok)
    throw new Error(
      tr.t(
        'the server refused to empty the folder',
        'le serveur a refusé de vider le dossier',
        'der Server hat das Leeren des Ordners abgelehnt',
        'el servidor se negó a vaciar la carpeta',
        'サーバーがフォルダーを空にすることを拒否しました',
      ),
    );
  return count;
}

/**
 * Move every message of a mailbox to another ("Delete all" on Sent -> Trash).
 */
export async function moveMailbox(
  client: ImapFlow,
  srcMailbox: string,
  destMailbox: string,
  tr: Translator,
): Promise<number> {
  const box = await client.mailboxOpen(srcMailbox);
  // Read the count first: imapflow updates `box` live, so after the move it
  // says 0.
  const count = box.exists;
  if (!count) return 0;
  const r = await client.messageMove('1:*', destMailbox);
  if (!r) throw commandFailed(tr, 'MOVE', destMailbox);
  return count;
}

/**
 * Permanently remove a set of uids (only those - the expunge names exactly
 * them).
 */
export async function expungeUids(
  client: ImapFlow,
  mailbox: string,
  uids: number[],
): Promise<number> {
  if (!uids.length) return 0;
  await client.mailboxOpen(mailbox);
  await client.messageDelete(uids.join(','), { uid: true });
  return uids.length;
}

/**
 * Keep the first copy of a just-sent message in Sent, expunge the others (same
 * Message-ID).
 */
export async function dedupSentCopies(
  client: ImapFlow,
  mailbox: string,
  uids: number[],
): Promise<number> {
  if (uids.length <= 1) return 0;
  return expungeUids(client, mailbox, uids.slice(1));
}

/**
 * Wait (bounded) for a message with this Message-ID to land in a mailbox - the
 * server's own Sent copy is filed a moment AFTER the SMTP submission. Polls the
 * uids above every one already held.
 */
export async function waitForMessageId(
  client: ImapFlow,
  mailbox: string,
  knownUids: Set<number>,
  messageId: string,
  timeoutMs: number,
  intervalMs: number,
): Promise<boolean> {
  if (!messageId) return false;
  let floor = 0;
  for (const u of knownUids) if (u > floor) floor = u;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // Re-SELECT so the server reports new arrivals.
    if (client.mailbox && (client.mailbox as any).path === mailbox) await client.mailboxClose();
    const box = await client.mailboxOpen(mailbox);
    if (box.exists) {
      const fetched = await client.fetchAll(
        `${floor + 1}:*`,
        { uid: true, headers: ['message-id'] },
        { uid: true },
      );
      // `N:*` always returns at least the last message, even below N - hence
      // the uid filter.
      const found = fetched.some((f) => {
        if (!(f.uid > floor)) return false;
        const m = (f.headers?.toString('latin1') ?? '').match(/message-id:\s*<?([^>\s]+)>?/i);
        return !!m && m[1] === messageId;
      });
      if (found) return true;
    }
    if (Date.now() + intervalMs > deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * APPEND a composed message as a draft (\Draft + \Seen).
 */
export async function appendDraft(
  client: ImapFlow,
  mailbox: string,
  message: Buffer,
  tr: Translator,
): Promise<void> {
  const r = await client.append(mailbox, message, ['\\Draft', '\\Seen']);
  if (!r) throw commandFailed(tr, 'APPEND', mailbox);
}

/**
 * APPEND a just-sent message to Sent as already read (\Seen). Its error only
 * reaches the log (the send's follow-up never fails the send), so it stays in
 * English.
 */
export async function appendSent(
  client: ImapFlow,
  mailbox: string,
  message: Buffer,
): Promise<void> {
  const r = await client.append(mailbox, message, ['\\Seen']);
  if (!r) throw new Error(`APPEND to ${mailbox} failed`);
}

/**
 * APPEND an imported message (a saved .eml) as already read, dated by its own
 * Date header (`date`, the INTERNALDATE the server sorts by) so it lands where
 * it belongs in time, not at "now".
 * Returns the uid the server gave it (APPENDUID), or null when it does not say.
 */
export async function appendImported(
  client: ImapFlow,
  mailbox: string,
  message: Buffer,
  date: Date | null,
  tr: Translator,
): Promise<number | null> {
  const r = await client.append(mailbox, message, ['\\Seen'], date ?? undefined);
  if (!r) throw commandFailed(tr, 'APPEND', mailbox);
  return typeof r === 'object' && r.uid ? Number(r.uid) : null;
}

/**
 * The complete raw source of several messages of one mailbox (the body
 * prefetch). PEEK.
 */
export async function fetchRaws(
  client: ImapFlow,
  mailbox: string,
  uids: number[],
): Promise<[number, Buffer][]> {
  if (!uids.length) return [];
  await client.mailboxOpen(mailbox);
  const out: [number, Buffer][] = [];
  for (const chunk of chunks(uids, 25)) {
    for (const f of await client.fetchAll(
      chunk.join(','),
      { uid: true, source: true },
      { uid: true },
    )) {
      if (f.uid && f.source) out.push([f.uid, f.source]);
    }
  }
  return out;
}

/**
 * One message's complete raw source (BODY.PEEK[] - fetching never marks it
 * read).
 */
export async function fetchRaw(
  client: ImapFlow,
  mailbox: string,
  uid: number,
  tr: Translator,
): Promise<Buffer> {
  await client.mailboxOpen(mailbox);
  const f = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
  if (!f || !f.source)
    throw new Error(
      tr.t(
        `message uid ${uid} is no longer on the server`,
        `le message (UID ${uid}) n'est plus sur le serveur`,
        `die Nachricht (UID ${uid}) ist nicht mehr auf dem Server`,
        `el mensaje (UID ${uid}) ya no está en el servidor`,
        `メッセージ（UID ${uid}）はもうサーバーにありません`,
      ),
    );
  return f.source;
}
