// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// sendService.ts - the compose window's "Send" and "Save draft".
//
// Send: build the MIME (mimeBuild.ts) -> SMTP submission (smtpClient.ts, the
// point of no return) -> a BEST-EFFORT IMAP follow-up: the Sent copy (APPENDed,
// or - when the server is known to file its own - waited for), the Sent
// re-sync, and removing the draft the message was composed from. A follow-up
// failure is logged, never surfaced: the mail is already out, and the user must
// never be told a delivered message failed. Save draft: build -> APPEND to
// Drafts (\Draft \Seen) -> expunge the draft it replaces -> re-sync Drafts.
// Both carry the built bytes onto the new local row, so the new copy opens
// without a download.
//==============================================================================

import fs from 'node:fs';
import path from 'node:path';
import type { ImapFlow } from 'imapflow';
import type { ContextServer } from '../context';
import { runInTransaction } from '../dbUtils';
import { nowSecs } from '../time';
import { emit } from '../events';
import { errText, logInfo, logWarn } from '../log';
import { listAccounts, setServerSavesSent, type Account } from '../accounts/accountsRepository';
import { serverOf } from '../accounts/accountsService';
import { touchKnownAddress } from '../addressBook/addressBookRepository';
import type { Translator } from '../../common/translator';
import { closeSession, connectWithRetry, type Auth } from './imapClient';
import {
  appendDraft,
  appendSent,
  dedupSentCopies,
  deleteMessage,
  syncFolder,
  waitForMessageId,
  type FolderSync,
} from './imapOps';
import { buildMessage, guessContentType, type OutgoingAttachment } from './mimeBuild';
import { messageIdOf, parseBody } from './mimeParse';
import * as repo from './mailRepository';
import { smtpSend } from './smtpClient';
import { accountAuth, withMutationRail, withSession } from './session';
import { matchedMoveUid } from './messageService';

export interface ComposeRequest {
  /**
   * "<accountId>:<identityId>" - the visible From and which account's SMTP
   * submits it.
   */
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  bodyHtml: string;
  /**
   * Absolute file paths (from the attach picker / a forward); the bytes are
   * read here.
   */
  attachments: string[];
  /**
   * The draft this message was composed from (Continue): replaced / removed
   * afterwards.
   */
  sourceId: number | null;
}

async function resolveSender(context: ContextServer, from: string) {
  const [a, i] = String(from ?? '')
    .split(':')
    .map((n) => Number(n));
  if (!Number.isInteger(a) || !Number.isInteger(i))
    throw new Error(
      context.t(
        `invalid sender: ${from}`,
        `expéditeur non valide : ${from}`,
        `ungültiger Absender: ${from}`,
        `remitente no válido: ${from}`,
        `無効な差出人：${from}`,
      ),
    );
  const account = (await listAccounts(context)).find((x) => x.id === a);
  if (!account)
    throw new Error(
      context.t(
        'That account no longer exists.',
        "Ce compte n'existe plus.",
        'Dieses Konto existiert nicht mehr.',
        'Esa cuenta ya no existe.',
        'そのアカウントはもう存在しません。',
      ),
    );
  const ident = account.identities.find((x) => x.id === i);
  if (!ident) {
    throw new Error(
      context.t(
        'That sender identity no longer exists.',
        "Cette identité d'expéditeur n'existe plus.",
        'Diese Absenderidentität existiert nicht mehr.',
        'Esa identidad de remitente ya no existe.',
        'その差出人情報はもう存在しません。',
      ),
    );
  }
  const fromEmail = ident.email.trim();
  if (!fromEmail) {
    throw new Error(
      context.t(
        'The sender identity has no address.',
        "L'identité d'expéditeur n'a pas d'adresse.",
        'Die Absenderidentität hat keine Adresse.',
        'La identidad de remitente no tiene dirección.',
        '差出人情報にアドレスがありません。',
      ),
    );
  }
  return { account, fromName: ident.displayName.trim(), fromEmail };
}

const cleanList = (v: unknown) =>
  (Array.isArray(v) ? v : []).map((s) => String(s).trim()).filter(Boolean);

function readAttachments(context: ContextServer, paths: string[]): OutgoingAttachment[] {
  return paths.map((p) => {
    let content: Buffer;
    try {
      content = fs.readFileSync(p);
    } catch (e) {
      const reason = errText(e);
      throw new Error(
        context.t(
          `Cannot read the attachment ${p}: ${reason}`,
          `Impossible de lire la pièce jointe ${p} : ${reason}`,
          `Der Anhang ${p} kann nicht gelesen werden: ${reason}`,
          `No se puede leer el archivo adjunto ${p}: ${reason}`,
          `添付ファイル${p}を読み取れません：${reason}`,
        ),
        { cause: e },
      );
    }
    const filename = path.basename(p) || 'attachment';
    return { filename, content, contentType: guessContentType(filename) };
  });
}

/**
 * The display name in a recipient string (`"Bob" <bob@x>` -> Bob), '' for a
 * bare address.
 */
function recipientDisplayName(s: string): string {
  const i = s.indexOf('<');
  return i >= 0 ? s.slice(0, i).trim().replace(/^"|"$/g, '').trim() : '';
}

interface Followup {
  draftRemoved: boolean;
  sentPass: FolderSync | null;
  learnedServerSavesSent: boolean;
}

/**
 * The Sent leg of the follow-up. Returns false when an IMAP call failed (the
 * session is then dropped, never reused for the draft removal).
 */
async function followupSent(
  client: ImapFlow,
  sent: { name: string; uidValidity: number; known: Set<number> },
  serverSavesSent: boolean,
  message: Buffer,
  out: Followup,
  tr: Translator,
): Promise<boolean> {
  if (serverSavesSent) {
    // This server files its own copy of every send (learned earlier): upload
    // nothing, wait (bounded) for its copy to land, then re-sync Sent so it
    // shows at once.
    logInfo('send', `${sent.name}: the server keeps its own copy of sent mail - not uploading one`);
    try {
      const found = await waitForMessageId(
        client,
        sent.name,
        sent.known,
        messageIdOf(message),
        10_000,
        750,
      );
      if (!found) {
        logWarn(
          'send',
          `${sent.name}: the server's copy did not show up yet - it will appear on the next sync`,
        );
      }
    } catch (e) {
      logWarn('send', `${sent.name}: waiting for the server's copy failed (${errText(e)})`);
      return false;
    }
    try {
      out.sentPass = await syncFolder(client, sent.name, sent.uidValidity, sent.known, tr);
      return true;
    } catch (e) {
      logWarn('send', `message sent, but re-syncing Sent failed: ${errText(e)}`);
      return false;
    }
  }
  try {
    await appendSent(client, sent.name, message);
  } catch (e) {
    logWarn('send', `message sent, but saving to Sent (${sent.name}) failed: ${errText(e)}`);
    return false;
  }
  logInfo('send', `saved a copy to ${sent.name}`);
  let pass: FolderSync;
  try {
    pass = await syncFolder(client, sent.name, sent.uidValidity, sent.known, tr);
  } catch (e) {
    logWarn('send', `message sent + copied, but re-syncing Sent failed: ${errText(e)}`);
    return false;
  }
  // Two new copies with this Message-ID (ours + the server's own) = this server
  // saves sent mail itself: remember it, collapse them to one, re-sync.
  const mid = messageIdOf(message);
  const dupUids = mid ? pass.newMessages.filter((m) => m.messageId === mid).map((m) => m.uid) : [];
  if (dupUids.length <= 1) {
    out.sentPass = pass;
    return true;
  }
  out.learnedServerSavesSent = true;
  try {
    const n = await dedupSentCopies(
      client,
      sent.name,
      dupUids.sort((a, b) => a - b),
    );
    logInfo('send', `the server also saved a copy to ${sent.name} - removed ${n} duplicate(s)`);
  } catch (e) {
    logWarn('send', `could not de-duplicate ${sent.name}: ${errText(e)}`);
    out.sentPass = pass;
    return false;
  }
  try {
    out.sentPass = await syncFolder(client, sent.name, sent.uidValidity, sent.known, tr);
    return true;
  } catch (e) {
    logWarn('send', `de-duplicated Sent, but re-syncing it failed: ${errText(e)}`);
    out.sentPass = pass;
    return false;
  }
}

/**
 * The best-effort IMAP follow-up of a send. Every failure is logged, never
 * thrown.
 */
async function sendFollowup(
  context: ContextServer,
  account: Account,
  auth: Auth,
  sent: { name: string; uidValidity: number; known: Set<number> } | null,
  source: { mailbox: string; uid: number } | null,
  message: Buffer,
): Promise<Followup> {
  const out: Followup = { draftRemoved: false, sentPass: null, learnedServerSavesSent: false };
  if (!sent && !source) return out;
  const [host, port, user] = serverOf(context, account);
  let client: ImapFlow | null;
  try {
    client = await connectWithRetry(host, port, user, auth, context);
  } catch (e) {
    logWarn('send', `message sent, but could not open IMAP for the follow-up: ${errText(e)}`);
    return out;
  }
  try {
    if (sent) {
      const healthy = await followupSent(
        client,
        sent,
        account.serverSavesSent,
        message,
        out,
        context,
      );
      if (!healthy) {
        await closeSession(client);
        client = null;
      }
    } else {
      logInfo(
        'send',
        'no Sent folder known for this account (run Update once) - skipped the sent copy',
      );
    }
    if (source) {
      if (!client) {
        try {
          client = await connectWithRetry(host, port, user, auth, context);
        } catch (e) {
          logWarn(
            'send',
            `message sent, but could not reopen IMAP to remove its draft: ${errText(e)}`,
          );
        }
      }
      if (client) {
        try {
          await deleteMessage(client, source.mailbox, source.uid, context);
          out.draftRemoved = true;
          logInfo('send', "removed the message's draft from Drafts");
        } catch (e) {
          logWarn('send', `message sent, but removing its draft failed: ${errText(e)}`);
        }
      }
    }
  } catch (e) {
    logWarn(
      'send',
      `message sent, but the IMAP follow-up failed (${errText(e)}) - Sent catches up on the next sync`,
    );
  } finally {
    await closeSession(client);
  }
  return out;
}

/**
 * Send a composed message.
 */
export async function sendMessage(context: ContextServer, request: ComposeRequest): Promise<void> {
  const { account, fromName, fromEmail } = await resolveSender(context, request.from);
  const to = cleanList(request.to);
  const cc = cleanList(request.cc);
  if (!to.length && !cc.length) {
    throw new Error(
      context.t(
        'The message has no recipients.',
        "Le message n'a aucun destinataire.",
        'Die Nachricht hat keine Empfänger.',
        'El mensaje no tiene destinatarios.',
        'メッセージに宛先が指定されていません。',
      ),
    );
  }
  const smtpHost = account.smtpServer.trim();
  if (!smtpHost) {
    throw new Error(
      context.t(
        'This account has no SMTP server configured - set it in the account settings.',
        "Ce compte n'a pas de serveur SMTP configuré - réglez-le dans les paramètres du compte.",
        'Für dieses Konto ist kein SMTP-Server eingerichtet - lege ihn in den Kontoeinstellungen fest.',
        'Esta cuenta no tiene ningún servidor SMTP configurado - configúralo en los ajustes de la cuenta.',
        'このアカウントにはSMTPサーバーが設定されていません：アカウント設定で指定してください。',
      ),
    );
  }
  const [, , user] = serverOf(context, account);
  const sentFolder = await repo.folderByRole(context, account.id, 'sent');
  const sent = sentFolder
    ? {
        id: sentFolder.id,
        name: sentFolder.name,
        uidValidity: await repo.folderUidValidity(context, sentFolder.id),
        known: new Set(await repo.folderUids(context, sentFolder.id)),
      }
    : null;
  const sourceLoc =
    request.sourceId !== null ? await repo.messageLocator(context, request.sourceId) : null;
  const attachments = readAttachments(context, cleanList(request.attachments));
  const message = await buildMessage({
    fromName,
    fromEmail,
    to,
    cc,
    subject: String(request.subject ?? ''),
    bodyHtml: String(request.bodyHtml ?? ''),
    attachments,
  });
  const auth = await accountAuth(context, account);
  await smtpSend(
    smtpHost,
    account.smtpPort,
    user,
    auth,
    fromEmail,
    [...to, ...cc],
    message,
    context,
  );
  logInfo('send', `sent "${request.subject}" to ${to.length + cc.length} recipient(s)`);

  // From here on nothing may fail the command: the message is out.
  const followup = await sendFollowup(
    context,
    account,
    auth,
    sent,
    sourceLoc ? { mailbox: sourceLoc.mailbox, uid: sourceLoc.uid } : null,
    message,
  );
  const parsed = followup.sentPass ? await parseBody(message) : null;
  try {
    await runInTransaction(context, async (ctx) => {
      if (followup.learnedServerSavesSent) {
        await setServerSavesSent(ctx, account.id, true);
        logInfo('send', `${account.name}: learned that the server keeps its own copy of sent mail`);
      }
      // Every recipient becomes a known address (an implicit spam-rescue trust
      // signal).
      const now = nowSecs();
      for (const r of [...to, ...cc]) {
        await touchKnownAddress(ctx, r, recipientDisplayName(r), now);
      }
      if (sent && followup.sentPass && parsed) {
        await repo.storeFolderPass(ctx, account.id, sent.id, followup.sentPass);
        const newUid = matchedMoveUid(messageIdOf(message), followup.sentPass);
        const newId = newUid !== null ? await repo.messageIdAt(ctx, sent.id, newUid) : null;
        if (newId !== null) await repo.storeMessageBody(ctx, newId, message, parsed);
      }
      if (followup.draftRemoved && request.sourceId !== null) {
        try {
          await repo.deleteMessageRow(ctx, request.sourceId);
        } catch {
          // the draft row was already gone
        }
      }
    });
  } catch (e) {
    logWarn('send', `message sent, but the local bookkeeping failed: ${errText(e)}`);
  }
  if (followup.sentPass) emit('sent://added', null);
  if (followup.draftRemoved) emit('draft://sent', { sourceId: request.sourceId });
}

/**
 * Save the composed message to the account's Drafts folder (replacing the draft
 * it continues).
 */
export function saveDraft(context: ContextServer, request: ComposeRequest): Promise<void> {
  return withMutationRail(async () => {
    const { account, fromName, fromEmail } = await resolveSender(context, request.from);
    const drafts = await repo.folderByRole(context, account.id, 'drafts');
    if (!drafts) {
      throw new Error(
        context.t(
          'This account has no Drafts folder yet - press Update to detect it first.',
          "Ce compte n'a pas encore de dossier Brouillons - appuyez sur Mettre à jour pour le détecter.",
          'Dieses Konto hat noch keinen Ordner „Entwürfe“ - klicke zuerst auf „Aktualisieren“, um ihn zu erkennen.',
          'Esta cuenta aún no tiene carpeta Borradores - pulsa Actualizar para detectarla primero.',
          'このアカウントにはまだ下書きフォルダーがありません：先に「更新」を押して検出してください。',
        ),
      );
    }
    const uidValidity = await repo.folderUidValidity(context, drafts.id);
    const known = new Set(await repo.folderUids(context, drafts.id));
    const sourceLoc =
      request.sourceId !== null ? await repo.messageLocator(context, request.sourceId) : null;
    const message = await buildMessage({
      fromName,
      fromEmail,
      to: cleanList(request.to),
      cc: cleanList(request.cc),
      subject: String(request.subject ?? ''),
      bodyHtml: String(request.bodyHtml ?? ''),
      attachments: readAttachments(context, cleanList(request.attachments)),
    });
    const pass = await withSession(context, account, async (client) => {
      await appendDraft(client, drafts.name, message, context);
      if (sourceLoc) await deleteMessage(client, sourceLoc.mailbox, sourceLoc.uid, context);
      return syncFolder(client, drafts.name, uidValidity, known, context);
    });
    const parsed = await parseBody(message);
    const newId = await runInTransaction(context, async (ctx) => {
      await repo.storeFolderPass(ctx, account.id, drafts.id, pass);
      if (request.sourceId !== null) {
        try {
          await repo.deleteMessageRow(ctx, request.sourceId);
        } catch {
          // already pruned by the pass
        }
      }
      const newUid = matchedMoveUid(messageIdOf(message), pass);
      const id = newUid !== null ? await repo.messageIdAt(ctx, drafts.id, newUid) : null;
      if (id !== null) await repo.storeMessageBody(ctx, id, message, parsed);
      return id;
    });
    logInfo('compose', `saved draft "${request.subject}" to ${drafts.name} (${account.name})`);
    emit('draft://saved', { accountName: account.name, sourceId: request.sourceId, newId });
  });
}
