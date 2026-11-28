// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailRepository.ts - SQL for the mail store: folders (one row per server
// mailbox), messages (headers first, the raw body on first open) and their
// attachment rows. SQL only (context first).
//==============================================================================

import type { ContextServer } from '../context';
import { execute, getRow, getRows } from '../dbUtils';
import { nowSecs } from '../time';
import type { NewMessage, ParsedBody } from './mimeParse';
import type { FolderSync } from './imapOps';

export interface StoredFolder {
  id: number;
  name: string;
  role: string;
  uidValidity: number;
  /**
   * The CONDSTORE mark as a decimal string ('0' = unknown): a 64-bit value,
   * past a JS number.
   */
  highestModSeq: string;
}

export interface Attachment {
  id: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
}

/**
 * A message as the page sees it. body / bodyHtml / attachments are empty until
 * it is opened.
 */
export interface Message {
  id: number;
  accountId: number;
  accountName: string;
  folderId: number;
  uid: number;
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
  bodyLoaded: boolean;
  body: string;
  bodyHtml: string;
  attachments: Attachment[];
}

// --- folders -----------------------------------------------------------------

/**
 * Insert the folder if new (or refresh its role) and return its id.
 */
export async function upsertFolder(
  context: ContextServer,
  accountId: number,
  name: string,
  role: string,
  specialUse: boolean,
): Promise<number> {
  const row = await getRow<{ id: number }>(
    context,
    `INSERT INTO folders (account_id, name, role, special_use) VALUES (?, ?, ?, ?)
     ON CONFLICT(account_id, name) DO UPDATE SET role = excluded.role, special_use = excluded.special_use
     RETURNING id`,
    [accountId, name, role, specialUse ? 1 : 0],
  );
  return row!.id;
}

/**
 * The folder backing a role on one account, or null. When several carry the
 * role, the server-designated one (special_use) wins over a name-matched
 * label - where the server itself files things, so our Sent copy lands beside
 * the server's, not in a parallel folder.
 */
export function folderByRole(
  context: ContextServer,
  accountId: number,
  role: string,
): Promise<{ id: number; name: string } | null> {
  return getRow<{ id: number; name: string }>(
    context,
    `SELECT id, name FROM folders WHERE account_id = ? AND role = ?
     ORDER BY special_use DESC, id LIMIT 1`,
    [accountId, role],
  );
}

/**
 * EVERY folder of an account carrying a role (a whole-folder action must act on
 * all of them).
 */
export function foldersByRole(
  context: ContextServer,
  accountId: number,
  role: string,
): Promise<{ id: number; name: string }[]> {
  return getRows<{ id: number; name: string }>(
    context,
    'SELECT id, name FROM folders WHERE account_id = ? AND role = ?',
    [accountId, role],
  );
}

export async function listFolders(
  context: ContextServer,
  accountId: number,
): Promise<StoredFolder[]> {
  const rows = await getRows<{
    id: number;
    name: string;
    role: string;
    uid_validity: number;
    highest_mod_seq: string;
  }>(
    context,
    `SELECT id, name, role, uid_validity, CAST(highest_mod_seq AS TEXT) AS highest_mod_seq
     FROM folders WHERE account_id = ?`,
    [accountId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    role: r.role,
    uidValidity: r.uid_validity,
    highestModSeq: r.highest_mod_seq,
  }));
}

export async function folderMessageIds(
  context: ContextServer,
  folderId: number,
): Promise<string[]> {
  const rows = await getRows<{ message_id: string }>(
    context,
    "SELECT message_id FROM messages WHERE folder_id = ? AND message_id != ''",
    [folderId],
  );
  return rows.map((r) => r.message_id);
}

export async function folderUids(context: ContextServer, folderId: number): Promise<number[]> {
  const rows = await getRows<{ uid: number }>(
    context,
    'SELECT uid FROM messages WHERE folder_id = ?',
    [folderId],
  );
  return rows.map((r) => r.uid);
}

export async function folderUidValidity(context: ContextServer, folderId: number): Promise<number> {
  const row = await getRow<{ uid_validity: number }>(
    context,
    'SELECT uid_validity FROM folders WHERE id = ?',
    [folderId],
  );
  return row?.uid_validity ?? 0;
}

async function setFolderState(
  context: ContextServer,
  id: number,
  uidValidity: number,
  uidNext: number,
  highestModSeq: string,
): Promise<void> {
  await execute(
    context,
    `UPDATE folders SET uid_validity = ?, uid_next = ?, highest_mod_seq = ?, last_sync = ?
     WHERE id = ?`,
    [uidValidity, uidNext, highestModSeq, nowSecs(), id],
  );
}

/**
 * Drop every message of a folder (a changed UIDVALIDITY, or an emptied folder).
 */
export async function clearFolder(context: ContextServer, folderId: number): Promise<number> {
  const removed = await getRows<{ id: number }>(
    context,
    'DELETE FROM messages WHERE folder_id = ? RETURNING id',
    [folderId],
  );
  return removed.length;
}

// --- messages ----------------------------------------------------------------

const MESSAGE_COLS = `m.id, m.account_id, a.name AS account_name, m.folder_id, m.uid, m.sender,
  m.recipient, m.recipients, m.cc, m.reply_to, m.subject, m.internal_date, m.sent_date, m.unread,
  m.flagged, m.size_bytes, m.has_attachments, m.body, m.body_html, (m.raw IS NOT NULL) AS body_loaded`;

interface MessageRow {
  id: number;
  account_id: number;
  account_name: string;
  folder_id: number;
  uid: number;
  sender: string;
  recipient: string;
  recipients: string;
  cc: string;
  reply_to: string;
  subject: string;
  internal_date: number;
  sent_date: number;
  unread: number;
  flagged: number;
  size_bytes: number;
  has_attachments: number;
  body: string;
  body_html: string;
  body_loaded: number;
}

const splitLines = (s: string) =>
  String(s ?? '')
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean);

function mapMessage(r: MessageRow): Message {
  return {
    id: r.id,
    accountId: r.account_id,
    accountName: r.account_name,
    folderId: r.folder_id,
    uid: r.uid,
    sender: r.sender,
    recipient: r.recipient,
    recipients: splitLines(r.recipients),
    cc: splitLines(r.cc),
    replyTo: r.reply_to,
    subject: r.subject,
    internalDate: r.internal_date,
    sentDate: r.sent_date,
    unread: !!r.unread,
    flagged: !!r.flagged,
    sizeBytes: r.size_bytes,
    hasAttachments: !!r.has_attachments,
    bodyLoaded: !!r.body_loaded,
    body: r.body,
    bodyHtml: r.body_html,
    attachments: [],
  };
}

/**
 * Escape the LIKE metacharacters so a typed needle matches literally (with
 * ESCAPE '\').
 */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * The messages of one role, newest first, capped at `limit` - one account, or
 * every account (the unified view: one ORDER BY, since every account syncs into
 * this one table). A query filters on subject / sender / plain-text body,
 * case-insensitive in every alphabet (the body only once opened).
 */
export async function listMessages(
  context: ContextServer,
  role: string,
  accountId: number | null,
  query: string | null,
  limit: number,
): Promise<Message[]> {
  let sql = `SELECT ${MESSAGE_COLS} FROM messages m
    JOIN folders f ON f.id = m.folder_id
    JOIN accounts a ON a.id = m.account_id
    WHERE f.role = ?`;
  const params: (string | number)[] = [role];
  if (accountId !== null) {
    sql += ' AND m.account_id = ?';
    params.push(accountId);
  }
  const q = (query ?? '').trim();
  if (q) {
    const needle = `%${escapeLike(q.toLowerCase())}%`;
    sql += ` AND (lower_unicode(m.subject) LIKE ? ESCAPE '\\'
      OR lower_unicode(m.sender) LIKE ? ESCAPE '\\'
      OR lower_unicode(m.body) LIKE ? ESCAPE '\\')`;
    params.push(needle, needle, needle);
  }
  sql += ' ORDER BY m.internal_date DESC, m.id DESC LIMIT ?';
  params.push(Math.max(1, limit));
  const rows = await getRows<MessageRow>(context, sql, params);
  return rows.map(mapMessage);
}

/**
 * Unread counts per (role, account), for the folder tree badges. Roleless
 * folders excluded.
 */
export async function unreadCounts(context: ContextServer) {
  const rows = await getRows<{ role: string; account_id: number; n: number }>(
    context,
    `SELECT f.role, m.account_id, COUNT(*) AS n FROM messages m
     JOIN folders f ON f.id = m.folder_id
     WHERE m.unread = 1 AND f.role <> '' GROUP BY f.role, m.account_id`,
  );
  return rows.map((r) => ({ role: r.role, accountId: r.account_id, count: r.n }));
}

async function attachmentsFor(context: ContextServer, messageId: number): Promise<Attachment[]> {
  const rows = await getRows<{
    id: number;
    filename: string;
    mime_type: string;
    size_bytes: number;
  }>(
    context,
    `SELECT id, filename, mime_type, size_bytes FROM attachments WHERE message_id = ?
     ORDER BY part_index, id`,
    [messageId],
  );
  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
  }));
}

/**
 * One message with its attachments, or null.
 */
export async function messageById(context: ContextServer, id: number): Promise<Message | null> {
  const r = await getRow<MessageRow>(
    context,
    `SELECT ${MESSAGE_COLS} FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ?`,
    [id],
  );
  if (!r) return null;
  const m = mapMessage(r);
  m.attachments = await attachmentsFor(context, id);
  return m;
}

/**
 * Where a message lives on the server + its folder role.
 */
export async function messageLocator(
  context: ContextServer,
  id: number,
): Promise<{ accountId: number; mailbox: string; uid: number; role: string } | null> {
  const r = await getRow<{ account_id: number; name: string; uid: number; role: string }>(
    context,
    `SELECT m.account_id, f.name, m.uid, f.role FROM messages m
     JOIN folders f ON f.id = m.folder_id WHERE m.id = ?`,
    [id],
  );
  return r ? { accountId: r.account_id, mailbox: r.name, uid: r.uid, role: r.role } : null;
}

export async function messageSender(context: ContextServer, id: number): Promise<string | null> {
  const row = await getRow<{ sender: string }>(
    context,
    'SELECT sender FROM messages WHERE id = ?',
    [id],
  );
  return row?.sender ?? null;
}

/**
 * Insert the new messages of a pass, ignoring uids already stored. Returns how
 * many were added.
 */
export async function insertMessages(
  context: ContextServer,
  accountId: number,
  folderId: number,
  rows: NewMessage[],
): Promise<number> {
  const now = nowSecs();
  let added = 0;
  const stmt = `INSERT OR IGNORE INTO messages
    (account_id, folder_id, uid, message_id, sender, recipient, recipients, cc, reply_to, subject,
     internal_date, sent_date, unread, flagged, size_bytes, has_attachments, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`;
  for (const m of rows) {
    const inserted = await getRow<{ id: number }>(context, stmt, [
      accountId,
      folderId,
      m.uid,
      m.messageId,
      m.sender,
      m.recipient,
      m.recipients.join('\n'),
      m.cc.join('\n'),
      m.replyTo,
      m.subject,
      m.internalDate,
      m.sentDate,
      m.unread ? 1 : 0,
      m.flagged ? 1 : 0,
      m.sizeBytes,
      m.hasAttachments ? 1 : 0,
      now,
    ]);
    if (inserted) added++;
  }
  return added;
}

/**
 * Apply the server's current flags. Returns how many rows actually changed.
 */
async function setMessageFlags(
  context: ContextServer,
  folderId: number,
  flags: [number, boolean, boolean][],
): Promise<number> {
  let changed = 0;
  for (const [uid, unread, flagged] of flags) {
    const u = unread ? 1 : 0;
    const f = flagged ? 1 : 0;
    const updated = await getRow<{ id: number }>(
      context,
      `UPDATE messages SET unread = ?, flagged = ?
       WHERE folder_id = ? AND uid = ? AND (unread <> ? OR flagged <> ?) RETURNING id`,
      [u, f, folderId, uid, u, f],
    );
    if (updated) changed++;
  }
  return changed;
}

/**
 * Delete the folder's messages missing from the server's list (expunge
 * detection). Only uids at or above `minUid` are considered; `keep` = every uid
 * the server did list.
 */
async function deleteMissingMessages(
  context: ContextServer,
  folderId: number,
  minUid: number,
  keep: number[],
): Promise<number> {
  // The uid list is numbers straight from the server (never user input), so
  // inlining is safe.
  const sql = keep.length
    ? `DELETE FROM messages WHERE folder_id = ? AND uid >= ? AND uid NOT IN (${keep
        .map((u) => Math.trunc(Number(u)))
        .join(',')}) RETURNING id`
    : 'DELETE FROM messages WHERE folder_id = ? AND uid >= ? RETURNING id';
  const removed = await getRows<{ id: number }>(context, sql, [folderId, minUid]);
  return removed.length;
}

/**
 * Store a message's raw source and everything derived from it (one
 * transaction - the caller's).
 */
export async function storeMessageBody(
  context: ContextServer,
  id: number,
  raw: Buffer | Uint8Array,
  parsed: ParsedBody,
): Promise<void> {
  await execute(
    context,
    'UPDATE messages SET raw = ?, body = ?, body_html = ?, has_attachments = ? WHERE id = ?',
    [raw, parsed.text, parsed.html, parsed.attachments.length ? 1 : 0, id],
  );
  await execute(context, 'DELETE FROM attachments WHERE message_id = ?', [id]);
  for (const [partIndex, filename, mime, size] of parsed.attachments) {
    await execute(
      context,
      `INSERT INTO attachments (message_id, part_index, filename, mime_type, size_bytes)
       VALUES (?, ?, ?, ?, ?)`,
      [id, partIndex, filename, mime, size],
    );
  }
}

/**
 * A message's stored raw source, or null (not fetched yet / unknown id).
 */
export async function messageRaw(context: ContextServer, id: number): Promise<Buffer | null> {
  const r = await getRow<{ raw: Uint8Array | null }>(
    context,
    'SELECT raw FROM messages WHERE id = ?',
    [id],
  );
  return r?.raw ? Buffer.from(r.raw) : null;
}

/**
 * The Message-ID + any raw body, to carry a downloaded body across a move.
 */
export async function messageCarry(
  context: ContextServer,
  id: number,
): Promise<{ messageId: string; raw: Buffer | null } | null> {
  const r = await getRow<{ message_id: string; raw: Uint8Array | null }>(
    context,
    'SELECT message_id, raw FROM messages WHERE id = ?',
    [id],
  );
  return r ? { messageId: r.message_id, raw: r.raw ? Buffer.from(r.raw) : null } : null;
}

export async function messageIdAt(
  context: ContextServer,
  folderId: number,
  uid: number,
): Promise<number | null> {
  const row = await getRow<{ id: number }>(
    context,
    'SELECT id FROM messages WHERE folder_id = ? AND uid = ?',
    [folderId, uid],
  );
  return row?.id ?? null;
}

/**
 * Returns how many rows changed (0 or 1).
 */
export async function setMessageUnread(
  context: ContextServer,
  id: number,
  unread: boolean,
): Promise<number> {
  const updated = await getRow<{ id: number }>(
    context,
    'UPDATE messages SET unread = ? WHERE id = ? RETURNING id',
    [unread ? 1 : 0, id],
  );
  return updated ? 1 : 0;
}

export async function markFolderReadLocal(
  context: ContextServer,
  folderId: number,
): Promise<number> {
  const cleared = await getRows<{ id: number }>(
    context,
    'UPDATE messages SET unread = 0 WHERE folder_id = ? AND unread = 1 RETURNING id',
    [folderId],
  );
  return cleared.length;
}

export async function deleteMessageRow(context: ContextServer, id: number): Promise<void> {
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM messages WHERE id = ? RETURNING id',
    [id],
  );
  if (!deleted) throw new Error(`no message with id ${id}`);
}

export async function attachmentMeta(
  context: ContextServer,
  id: number,
): Promise<{ messageId: number; partIndex: number; filename: string; mimeType: string } | null> {
  const r = await getRow<{
    message_id: number;
    part_index: number;
    filename: string;
    mime_type: string;
  }>(context, 'SELECT message_id, part_index, filename, mime_type FROM attachments WHERE id = ?', [
    id,
  ]);
  return r
    ? {
        messageId: r.message_id,
        partIndex: r.part_index,
        filename: r.filename,
        mimeType: r.mime_type,
      }
    : null;
}

export async function attachmentPartsOf(
  context: ContextServer,
  messageId: number,
): Promise<[number, string][]> {
  const rows = await getRows<{ part_index: number; filename: string }>(
    context,
    'SELECT part_index, filename FROM attachments WHERE message_id = ? ORDER BY part_index, id',
    [messageId],
  );
  return rows.map((r) => [r.part_index, r.filename]);
}

/**
 * Apply one folder pass to the store: wipe on a UIDVALIDITY change, insert the
 * new messages, reflag the known ones, drop the expunged. `modSeq` = the
 * CONDSTORE mark to record ('0' = unknown, which makes the next cheap poll
 * re-verify the folder - right after a mutation that changed it).
 */
export async function storeFolderPass(
  context: ContextServer,
  accountId: number,
  folderId: number,
  pass: FolderSync,
  modSeq = '0',
): Promise<{ added: number; updated: number; removed: number }> {
  if (pass.uidValidityChanged) await clearFolder(context, folderId);
  const added = await insertMessages(context, accountId, folderId, pass.newMessages);
  const updated = await setMessageFlags(context, folderId, pass.window);
  let removed: number;
  if (pass.window.length) {
    // The window is the WHOLE folder (FETCH 1:*), so every stored uid missing
    // from it was expunged.
    const keep = pass.window.map(([uid]) => uid);
    removed = await deleteMissingMessages(context, folderId, 0, keep);
  } else {
    // The server holds nothing in this folder (emptied elsewhere): neither
    // should we.
    removed = await clearFolder(context, folderId);
  }
  await setFolderState(context, folderId, pass.uidValidity, pass.uidNext, modSeq);
  return { added, updated, removed };
}
