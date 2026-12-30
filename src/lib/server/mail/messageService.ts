// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// messageService.ts - what the message list and the reading pane do with a
// stored message: list, open (the lazy body download), the Source view, read /
// unread, move, delete, "Delete all", "Mark all as read", and the attachments.
//
// Every write reaches the SERVER first and the local row only once the server
// accepted it: a local flag the server never got would silently revert on the
// next sync. Mutations go through the one-at-a-time rail
// (session.withMutationRail).
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { roleLabel } from '../../common/mailLabels';
import type { ContextServer } from '../context';
import { runInTransaction } from '../dbUtils';
import { errText, logInfo, logWarn } from '../log';
import { listAccounts } from '../accounts/accountsRepository';
import { accountOrThrow } from '../accounts/accountsService';
import { forgetKnownAddress } from '../addressBook/addressBookRepository';
import { feedUnreadCounts } from '../feeds/feedsService';
import { appTempDir, openWithDefaultApp } from '../sys';
import {
  deleteMessage,
  emptyMailbox,
  fetchRaw,
  markAllSeen,
  moveMailbox,
  moveMessage,
  storeSeen,
  syncFolder,
  type FolderSync,
} from './imapOps';
import { attachmentBytes, parseBody, sanitizeFilename } from './mimeParse';
import * as repo from './mailRepository';
import { withMutationRail, withSession } from './session';
import { SYNCED_ROLES } from './syncService';

export function messagesList(
  context: ContextServer,
  role: string | null,
  accountId: number | null,
  query: string | null,
  limit: number | null,
) {
  return repo.listMessages(context, role || 'inbox', accountId, query, limit ?? 500);
}

/**
 * Unread counts for the tree badges: mail per (role, account) + one `feeds` row
 * per feed.
 */
export async function unreadCounts(context: ContextServer) {
  return [...(await repo.unreadCounts(context)), ...(await feedUnreadCounts(context))];
}

async function messageOrThrow(context: ContextServer, id: number) {
  const loc = await repo.messageLocator(context, id);
  if (!loc)
    throw new Error(
      context.t(
        `No message with id ${id}.`,
        `Aucun message avec l'identifiant ${id}.`,
        `Keine Nachricht mit der ID ${id}.`,
        `No hay ningún mensaje con el ID ${id}.`,
        `ID${id}のメッセージはありません。`,
      ),
    );
  return loc;
}

/**
 * The message's raw source, fetched from the server and stored on first use
 * (with everything derived from it, so a message is either header-only or fully
 * parsed - never half of each).
 */
export async function ensureRaw(context: ContextServer, id: number): Promise<Buffer> {
  const stored = await repo.messageRaw(context, id);
  if (stored) return stored;
  const loc = await messageOrThrow(context, id);
  const account = await accountOrThrow(context, loc.accountId);
  const raw = await withSession(context, account, (client) =>
    fetchRaw(client, loc.mailbox, loc.uid, context),
  );
  const parsed = await parseBody(raw);
  await runInTransaction(context, (ctx) => repo.storeMessageBody(ctx, id, raw, parsed));
  logInfo(
    'messages',
    `fetched message #${id} (${raw.length} bytes, ${parsed.attachments.length} attachment(s))`,
  );
  return raw;
}

/**
 * The message with its body and attachments, downloading them on the first
 * open. The body and the attachment rows are re-derived from the kept raw
 * source on EVERY open, so they always match the current parser, whatever
 * stored them (a sync, an import, a send).
 */
export async function messageBody(context: ContextServer, id: number) {
  const raw = await ensureRaw(context, id);
  const parsed = await parseBody(raw);
  await runInTransaction(context, (ctx) => repo.storeMessageBody(ctx, id, raw, parsed));
  const m = await repo.messageById(context, id);
  if (!m)
    throw new Error(
      context.t(
        `No message with id ${id}.`,
        `Aucun message avec l'identifiant ${id}.`,
        `Keine Nachricht mit der ID ${id}.`,
        `No hay ningún mensaje con el ID ${id}.`,
        `ID${id}のメッセージはありません。`,
      ),
    );
  return m;
}

/**
 * The full RFC 5322 source (the server's own bytes, lossily decoded, CRLF ->
 * LF).
 */
export async function messageSource(context: ContextServer, id: number): Promise<string> {
  const raw = await ensureRaw(context, id);
  return raw.toString('utf8').replace(/\r\n/g, '\n');
}

/**
 * Mark one message read / unread, on the server first. Returns the updated
 * message.
 */
export function messageSetRead(context: ContextServer, id: number, read: boolean) {
  return withMutationRail(async () => {
    const loc = await messageOrThrow(context, id);
    const account = await accountOrThrow(context, loc.accountId);
    await withSession(context, account, (client) =>
      storeSeen(client, loc.mailbox, loc.uid, read, context),
    );
    const written = await repo.setMessageUnread(context, id, !read);
    if (written !== 1) throw new Error(`expected to update exactly 1 message, updated ${written}`);
    logInfo(
      'messages',
      `marked message #${id} (uid ${loc.uid}) as ${read ? 'read' : 'unread'} on the server`,
    );
    return repo.messageById(context, id);
  });
}

/**
 * "Mark all as read" for a role, on one account or every account (null).
 */
export function markFolderRead(context: ContextServer, role: string, accountId: number | null) {
  return withMutationRail(async () => {
    const accounts = (await listAccounts(context)).filter(
      (a) => accountId === null || a.id === accountId,
    );
    if (!accounts.length) {
      throw new Error(
        context.t(
          'There is no account to mark read.',
          "Il n'y a aucun compte à marquer comme lu.",
          'Es gibt kein Konto, das als gelesen markiert werden kann.',
          'No hay ninguna cuenta que marcar como leída.',
          '既読にするアカウントがありません。',
        ),
      );
    }
    let total = 0;
    for (const account of accounts) {
      // ALL folders of the role: the pane's count spans every one.
      const folders = await repo.foldersByRole(context, account.id, role);
      if (!folders.length) continue;
      const held = await withSession(context, account, async (client) => {
        const out: [number, number][] = [];
        // A per-folder failure aborts the account, so no local flag is cleared
        // for a folder the server did not mark.
        for (const f of folders) out.push([f.id, await markAllSeen(client, f.name)]);
        return out;
      });
      await runInTransaction(context, async (ctx) => {
        for (const [folderId, inFolder] of held) {
          const cleared = await repo.markFolderReadLocal(ctx, folderId);
          logInfo(
            'messages',
            `marked a ${role} folder of "${account.name}" as read (${cleared} unread cleared, ${inFolder} in folder)`,
          );
          total += inFolder;
        }
      });
    }
    return total;
  });
}

/**
 * The uid the moved message landed on, so an already-downloaded body can be
 * carried onto the new copy: matched by Message-ID, else the lone newcomer of
 * the pass. null = cannot be pinned down.
 */
export function matchedMoveUid(messageId: string, pass: FolderSync): number | null {
  if (messageId) {
    const hits = pass.newMessages.filter((m) => m.messageId === messageId);
    if (hits.length === 1) return hits[0].uid;
  }
  return pass.newMessages.length === 1 ? pass.newMessages[0].uid : null;
}

/**
 * Move one message to its account's folder for `targetRole`, server-side, then
 * mirror it: drop the source row and fold the destination's refreshed contents
 * in (the copy got a NEW uid there), carrying any downloaded body over so it
 * opens without a re-download.
 */
async function moveToRole(context: ContextServer, id: number, targetRole: string) {
  const loc = await messageOrThrow(context, id);
  const account = await accountOrThrow(context, loc.accountId);
  const carry = await repo.messageCarry(context, id);
  const dest = await repo.folderByRole(context, loc.accountId, targetRole);
  if (!dest) {
    const folderName = roleLabel(context, targetRole);
    throw new Error(
      context.t(
        `This account has no ${folderName} folder yet - press Update to detect it first.`,
        `Ce compte n'a pas encore de dossier ${folderName} - appuyez sur Mettre à jour pour le détecter.`,
        `Dieses Konto hat noch keinen Ordner „${folderName}“ - klicke zuerst auf „Aktualisieren“, um ihn zu erkennen.`,
        `Esta cuenta aún no tiene carpeta ${folderName} - pulsa Actualizar para detectarla primero.`,
        `このアカウントにはまだ${folderName}フォルダーがありません：先に「更新」を押して検出してください。`,
      ),
    );
  }
  const destUidValidity = await repo.folderUidValidity(context, dest.id);
  const destKnown = new Set(await repo.folderUids(context, dest.id));
  const pass = await withSession(context, account, async (client) => {
    await moveMessage(client, loc.mailbox, loc.uid, dest.name, context);
    return syncFolder(client, dest.name, destUidValidity, destKnown, context);
  });
  const parsed = carry?.raw ? await parseBody(carry.raw) : null;
  await runInTransaction(context, async (ctx) => {
    await repo.deleteMessageRow(ctx, id);
    await repo.storeFolderPass(ctx, loc.accountId, dest.id, pass);
    if (carry?.raw && parsed) {
      const newUid = matchedMoveUid(carry.messageId, pass);
      const newId = newUid !== null ? await repo.messageIdAt(ctx, dest.id, newUid) : null;
      if (newId !== null) await repo.storeMessageBody(ctx, newId, carry.raw, parsed);
    }
  });
}

/**
 * Delete one message: outside Trash it MOVES to the account's Trash; in Trash
 * it is expunged for good. The role is read from the message's own folder,
 * never from the page.
 */
export function messageDelete(context: ContextServer, id: number) {
  return withMutationRail(async () => {
    const loc = await messageOrThrow(context, id);
    if (loc.role !== 'trash') {
      await moveToRole(context, id, 'trash');
      logInfo('messages', `moved message #${id} (uid ${loc.uid}) to Trash`);
      return;
    }
    const account = await accountOrThrow(context, loc.accountId);
    await withSession(context, account, (client) =>
      deleteMessage(client, loc.mailbox, loc.uid, context),
    );
    await repo.deleteMessageRow(context, id);
    logInfo('messages', `permanently deleted message #${id} (uid ${loc.uid})`);
  });
}

/**
 * Move one message to another pane role of its own account (the row menu's
 * "Move to").
 */
export function messageMove(context: ContextServer, id: number, role: string) {
  return withMutationRail(async () => {
    if (!SYNCED_ROLES.includes(role)) throw new Error(`unknown target folder role ${role}`);
    const loc = await messageOrThrow(context, id);
    if (role === loc.role) {
      throw new Error(
        context.t(
          'The message is already in that folder.',
          'Le message est déjà dans ce dossier.',
          'Die Nachricht ist bereits in diesem Ordner.',
          'El mensaje ya está en esa carpeta.',
          'メッセージはすでにそのフォルダーにあります。',
        ),
      );
    }
    // Marking a sender Spam proves the implicit "I emailed them" trust was
    // wrong.
    const spamSender = role === 'spam' ? await repo.messageSender(context, id) : null;
    await moveToRole(context, id, role);
    logInfo('messages', `moved message #${id} (uid ${loc.uid}) to ${role}`);
    if (spamSender && (await forgetKnownAddress(context, spamSender))) {
      logInfo('known', 'removed a sender from the known addresses (marked spam)');
    }
  });
}

/**
 * "Delete all" on a Trash / Spam / Sent row, for one account or every account:
 * Trash and Spam are permanently emptied; Sent is MOVED to Trash (recoverable).
 * Every folder of the role is cleared.
 * Never inbox / drafts / backup, so a stray call cannot wipe primary mail.
 */
export function folderEmpty(context: ContextServer, role: string, accountId: number | null) {
  return withMutationRail(async () => {
    if (!['trash', 'spam', 'sent'].includes(role)) {
      const folderName = roleLabel(context, role);
      throw new Error(
        context.t(
          `The ${folderName} folder cannot be emptied.`,
          `Le dossier ${folderName} ne peut pas être vidé.`,
          `Der Ordner „${folderName}“ kann nicht geleert werden.`,
          `La carpeta ${folderName} no se puede vaciar.`,
          `${folderName}フォルダーは空にできません。`,
        ),
      );
    }
    const accounts = (await listAccounts(context)).filter(
      (a) => accountId === null || a.id === accountId,
    );
    if (!accounts.length) {
      throw new Error(
        context.t(
          'There is no account to empty.',
          "Il n'y a aucun compte à vider.",
          'Es gibt kein Konto zum Leeren.',
          'No hay ninguna cuenta que vaciar.',
          '空にするアカウントがありません。',
        ),
      );
    }
    let total = 0;
    for (const account of accounts) {
      const folders = await repo.foldersByRole(context, account.id, role);
      if (!folders.length) continue;
      logInfo(
        'messages',
        `"Delete all" on ${role} of "${account.name}": ${folders.length} folder(s) - ${folders.map((f) => f.name).join(', ')}`,
      );
      if (role === 'sent') {
        const trash = await repo.folderByRole(context, account.id, 'trash');
        if (!trash) {
          throw new Error(
            context.t(
              `"${account.name}" has no Trash folder yet - press Update to detect it first.`,
              `« ${account.name} » n'a pas encore de Corbeille - appuyez sur Mettre à jour pour la détecter.`,
              `„${account.name}“ hat noch keinen Papierkorb - klicke zuerst auf „Aktualisieren“, um ihn zu erkennen.`,
              `“${account.name}” aún no tiene la carpeta “Papelera”: pulsa “Actualizar” para detectarla primero.`,
              `「${account.name}」にはまだごみ箱フォルダーがありません：先に「更新」を押して検出してください。`,
            ),
          );
        }
        for (const sent of folders) {
          const trashUidValidity = await repo.folderUidValidity(context, trash.id);
          const trashKnown = new Set(await repo.folderUids(context, trash.id));
          const [moved, pass] = await withSession(context, account, async (client) => {
            const n = await moveMailbox(client, sent.name, trash.name, context);
            const pass = await syncFolder(
              client,
              trash.name,
              trashUidValidity,
              trashKnown,
              context,
            );
            return [n, pass] as const;
          });
          await runInTransaction(context, async (ctx) => {
            await repo.clearFolder(ctx, sent.id);
            await repo.storeFolderPass(ctx, account.id, trash.id, pass);
          });
          logInfo('messages', `moved Sent of "${account.name}" to Trash (${moved} message(s))`);
          total += moved;
        }
        continue;
      }
      // Each folder's own outcome: one bad folder must neither abort the rest
      // nor have its local rows wrongly cleared.
      const outcomes = await withSession(context, account, async (client) => {
        const out: [number, number | string][] = [];
        for (const f of folders) {
          try {
            out.push([f.id, await emptyMailbox(client, f.name, context)]);
          } catch (e) {
            out.push([f.id, errText(e)]);
          }
        }
        return out;
      });
      let firstError: string | null = null;
      for (const [folderId, outcome] of outcomes) {
        if (typeof outcome === 'number') {
          await repo.clearFolder(context, folderId);
          total += outcome;
          logInfo(
            'messages',
            `emptied a ${role} folder of "${account.name}" (${outcome} message(s))`,
          );
        } else {
          logWarn('messages', `could not empty a ${role} folder of "${account.name}": ${outcome}`);
          firstError ??= outcome;
        }
      }
      if (firstError) throw new Error(firstError);
    }
    return total;
  });
}

// --- attachments -------------------------------------------------------------

async function attachmentData(context: ContextServer, id: number): Promise<[string, Buffer]> {
  const meta = await repo.attachmentMeta(context, id);
  if (!meta) throw new Error(`no attachment with id ${id}`);
  const raw = await repo.messageRaw(context, meta.messageId);
  if (!raw) {
    throw new Error(
      context.t(
        'This message has not been downloaded yet.',
        "Ce message n'a pas encore été téléchargé.",
        'Diese Nachricht wurde noch nicht heruntergeladen.',
        'Este mensaje aún no se ha descargado.',
        'このメッセージはまだダウンロードされていません。',
      ),
    );
  }
  return [meta.filename, await attachmentBytes(raw, meta.partIndex)];
}

/**
 * An attachment as base64 (the inline image preview).
 */
export async function attachmentContent(context: ContextServer, id: number): Promise<string> {
  return (await attachmentData(context, id))[1].toString('base64');
}

/**
 * Open an attachment with the OS default app (written to a temp file first).
 */
export async function attachmentOpen(context: ContextServer, id: number): Promise<void> {
  const [filename, bytes] = await attachmentData(context, id);
  const file = path.join(appTempDir(), sanitizeFilename(filename));
  fs.writeFileSync(file, bytes);
  openWithDefaultApp(file);
  logInfo('attachments', `opened "${filename}" in the default app`);
}

/**
 * Save one attachment to the path the user chose (the page shows the main
 * process's save dialog).
 */
export async function attachmentDownload(context: ContextServer, id: number, target: string) {
  const [filename, bytes] = await attachmentData(context, id);
  fs.writeFileSync(target, bytes);
  logInfo('attachments', `saved "${filename}"`);
  return target;
}

/**
 * Save every attachment of a message into the folder the user chose.
 */
export async function attachmentsDownloadAll(
  context: ContextServer,
  messageId: number,
  dir: string,
) {
  const parts = await repo.attachmentPartsOf(context, messageId);
  if (!parts.length) {
    throw new Error(
      context.t(
        'This message has no attachments.',
        "Ce message n'a aucune pièce jointe.",
        'Diese Nachricht hat keine Anhänge.',
        'Este mensaje no tiene archivos adjuntos.',
        'このメッセージには添付ファイルがありません。',
      ),
    );
  }
  const raw = await repo.messageRaw(context, messageId);
  if (!raw) {
    throw new Error(
      context.t(
        'This message has not been downloaded yet.',
        "Ce message n'a pas encore été téléchargé.",
        'Diese Nachricht wurde noch nicht heruntergeladen.',
        'Este mensaje aún no se ha descargado.',
        'このメッセージはまだダウンロードされていません。',
      ),
    );
  }
  for (const [partIndex, filename] of parts) {
    fs.writeFileSync(
      path.join(dir, sanitizeFilename(filename)),
      await attachmentBytes(raw, partIndex),
    );
  }
  logInfo('attachments', `saved ${parts.length} file(s)`);
  return dir;
}

/**
 * A message's real attachments written to temp files, in the attach-picker's
 * {path, name, size} shape, so a Forward re-attaches them (the send reads the
 * bytes back from the paths).
 */
export async function forwardAttachments(context: ContextServer, messageId: number) {
  const parts = await repo.attachmentPartsOf(context, messageId);
  if (!parts.length) return [];
  const raw = await repo.messageRaw(context, messageId);
  if (!raw) {
    throw new Error(
      context.t(
        'This message has not been downloaded yet.',
        "Ce message n'a pas encore été téléchargé.",
        'Diese Nachricht wurde noch nicht heruntergeladen.',
        'Este mensaje aún no se ha descargado.',
        'このメッセージはまだダウンロードされていません。',
      ),
    );
  }
  const out: { path: string; name: string; size: number }[] = [];
  for (const [partIndex, filename] of parts) {
    const bytes = await attachmentBytes(raw, partIndex);
    const name = sanitizeFilename(filename);
    // Each part in its own folder, so its file keeps the original name (the
    // sent attachment name).
    const file = path.join(appTempDir('forward', String(messageId), String(partIndex)), name);
    fs.writeFileSync(file, bytes);
    out.push({ path: file, name, size: bytes.length });
  }
  logInfo('compose', `prepared ${out.length} attachment(s) to forward from message #${messageId}`);
  return out;
}
