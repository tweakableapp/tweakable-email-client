// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// emlService.ts - messages as .eml files: save one, import some into a folder,
// and view one opened from the file manager.
//
// An .eml file is simply a message's raw RFC 5322 source (headers + the whole
// MIME body, every attachment included) - exactly what the server stores and
// what `messages.raw` caches. So saving is writing those bytes, and importing
// is an IMAP APPEND of a file's bytes into the chosen folder: the message then
// lives on the server like any other (every device sees it) and the folder pass
// right after brings it into the list.
//
// Viewing an opened .eml is local only: the file is parsed into the store below
// (in memory, keyed by a random token, never in the database) and the page
// shows it in the same reading pane, with its attachments served from that
// store.
//==============================================================================

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { roleLabel } from '../../common/mailLabels';
import type { ContextServer } from '../context';
import { runInTransaction } from '../dbUtils';
import { logInfo, logWarn } from '../log';
import { accountOrThrow } from '../accounts/accountsService';
import { appTempDir, openWithDefaultApp } from '../sys';
import { appendImported, syncFolder } from './imapOps';
import {
  attachmentBytes,
  messageIdOf,
  parseBody,
  parseHeaderBlock,
  sanitizeFilename,
  type ParsedBody,
} from './mimeParse';
import * as repo from './mailRepository';
import { ensureRaw, matchedMoveUid } from './messageService';
import { withMutationRail, withSession } from './session';
import { SYNCED_ROLES } from './syncService';

/**
 * A message file bigger than this is refused (a server rarely accepts more than
 * ~50 MB anyway).
 */
const MAX_EML_BYTES = 100 * 1024 * 1024;

// --- save --------------------------------------------------------------------

/**
 * A file name for a message's .eml, from its subject ("message.eml" when there
 * is none).
 */
export function emlFileName(subject: string): string {
  const s = subject.trim();
  // sanitizeFilename names an empty input "attachment" - not what a message
  // file is.
  const base = s ? sanitizeFilename(s).replace(/\.+$/, '').slice(0, 120).trim() : '';
  return `${base || 'message'}.eml`;
}

/**
 * The default file name of a stored message's save dialog.
 */
export async function messageEmlName(context: ContextServer, id: number): Promise<string> {
  return emlFileName((await repo.messageById(context, id))?.subject ?? '');
}

/**
 * Save a message as an .eml file (its raw source, downloaded first if it never
 * was).
 */
export async function messageSaveEml(context: ContextServer, id: number, target: string) {
  const raw = await ensureRaw(context, id);
  fs.writeFileSync(target, raw);
  logInfo('messages', `saved message #${id} as an .eml file (${raw.length} bytes)`);
  return target;
}

// --- read + check a file -----------------------------------------------------

/**
 * Does `raw` look like a message? A header block first: its opening line is a
 * `Name: value` header (an mbox file's "From " separator line is refused - that
 * is a mailbox, not one message), and the headers name a sender, a date or a
 * subject. Enough to refuse a PDF or a photo picked by mistake.
 */
export function looksLikeMessage(raw: Buffer): boolean {
  const head = raw.subarray(0, 64 * 1024).toString('latin1');
  if (!/^[!-9;-~]+:/.test(head)) return false;
  const end = head.search(/\r?\n\r?\n/);
  const block = end >= 0 ? head.slice(0, end) : head;
  return /^(from|date|subject|message-id):/im.test(block);
}

/**
 * A message file's bytes, checked: exists, not too big, looks like a message.
 */
function readEml(context: ContextServer, file: string): Buffer {
  const name = path.basename(file);
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    throw new Error(
      context.t(
        `Cannot read the file "${name}".`,
        `Impossible de lire le fichier « ${name} ».`,
        `Die Datei „${name}“ kann nicht gelesen werden.`,
        `No se puede leer el archivo “${name}”.`,
        `ファイル「${name}」を読み取れません。`,
      ),
    );
  }
  if (size > MAX_EML_BYTES) {
    throw new Error(
      context.t(
        `"${name}" is too big to be a message (over 100 MB).`,
        `« ${name} » est trop gros pour être un message (plus de 100 Mo).`,
        `„${name}“ ist zu groß für eine Nachricht (über 100 MB).`,
        `“${name}” es demasiado grande para ser un mensaje (más de 100 MB).`,
        `「${name}」はメッセージとしては大きすぎます（100 MB超）。`,
      ),
    );
  }
  const raw = fs.readFileSync(file);
  if (!looksLikeMessage(raw)) {
    throw new Error(
      context.t(
        `"${name}" is not an email message (.eml) file.`,
        `« ${name} » n'est pas un fichier de message courriel (.eml).`,
        `„${name}“ ist keine E-Mail-Datei (.eml).`,
        `“${name}” no es un archivo de mensaje de correo (.eml).`,
        `「${name}」はメールメッセージ（.eml）ファイルではありません。`,
      ),
    );
  }
  return raw;
}

/**
 * IMAP wants CRLF line ends; an .eml saved by some tools (or edited on Linux)
 * has bare LFs. Done on the latin1 view, so 8-bit body bytes pass through
 * untouched.
 */
export function withCrlf(raw: Buffer): Buffer {
  return Buffer.from(raw.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1');
}

// --- import ------------------------------------------------------------------

/**
 * Import message files into one folder (a role) of one account: every file is
 * checked BEFORE anything reaches the server (one bad file aborts the import,
 * nothing half-done), then APPENDed as read with its own date, then one folder
 * pass brings them into the list - with their bodies, from the bytes already in
 * hand, so opening one downloads nothing. Returns how many landed in the
 * folder, and why the others did not (see appendAll).
 */
export function importEml(
  context: ContextServer,
  role: string,
  accountId: number,
  files: string[],
): Promise<ImportResult> {
  return withMutationRail(async () => {
    if (!SYNCED_ROLES.includes(role)) throw new Error(`unknown target folder role ${role}`);
    if (!files.length) return { imported: 0, warning: '' };
    const messages = files.map((f) => withCrlf(readEml(context, f)));
    return appendAll(context, role, accountId, messages);
  });
}

/**
 * Import the .eml open in the viewer (by its token) - see importEml.
 */
export function importOpenEml(
  context: ContextServer,
  token: string,
  role: string,
  accountId: number,
): Promise<ImportResult> {
  return withMutationRail(async () => {
    if (!SYNCED_ROLES.includes(role)) throw new Error(`unknown target folder role ${role}`);
    return appendAll(context, role, accountId, [withCrlf(openEmlOrThrow(context, token).raw)]);
  });
}

/**
 * An import's outcome: how many landed in the folder, and why the others did
 * not ('' = all did).
 */
export interface ImportResult {
  imported: number;
  warning: string;
}

async function appendAll(
  context: ContextServer,
  role: string,
  accountId: number,
  messages: Buffer[],
): Promise<ImportResult> {
  const account = await accountOrThrow(context, accountId);
  const folder = await repo.folderByRole(context, account.id, role);
  if (!folder) {
    const folderName = roleLabel(context, role);
    throw new Error(
      context.t(
        `"${account.name}" has no ${folderName} folder yet - press Update to detect it first.`,
        `« ${account.name} » n'a pas encore de dossier ${folderName} - appuyez sur Mettre à jour pour le détecter.`,
        `„${account.name}“ hat noch keinen Ordner „${folderName}“ - klicke zuerst auf „Aktualisieren“, um ihn zu erkennen.`,
        `“${account.name}” aún no tiene la carpeta “${folderName}”: pulsa “Actualizar” para detectarla primero.`,
        `「${account.name}」にはまだ${folderName}フォルダーがありません：先に「更新」を押して検出してください。`,
      ),
    );
  }
  const uidValidity = await repo.folderUidValidity(context, folder.id);
  const known = new Set(await repo.folderUids(context, folder.id));
  const dated = await Promise.all(
    messages.map(async (raw) => {
      const secs = (await parseHeaderBlock(raw, context)).sentDate;
      return { raw, date: secs > 0 ? new Date(secs * 1000) : null };
    }),
  );
  const [appendUids, pass] = await withSession(context, account, async (client) => {
    const uids: (number | null)[] = [];
    for (const m of dated)
      uids.push(await appendImported(client, folder.name, m.raw, m.date, context));
    return [uids, await syncFolder(client, folder.name, uidValidity, known, context)] as const;
  });
  // Where each message landed: the uid the server reported, when the folder now
  // holds it; else the newcomer with its Message-ID. null = it is not in the
  // folder. A server can accept an APPEND and still not show the message there:
  // Gmail keeps ONE copy per Message-ID, so importing a message the mailbox
  // already has (e.g. the original still in the Trash) only labels that copy,
  // which stays where it is.
  const inFolder = new Set(pass.window.map(([uid]) => uid));
  const landed = messages.map((raw, i) => {
    const uid = appendUids[i];
    if (uid !== null && inFolder.has(uid)) return uid;
    const id = messageIdOf(raw);
    const hit = id ? pass.newMessages.find((m) => m.messageId === id) : undefined;
    return hit ? hit.uid : uid === null && messages.length === 1 ? matchedMoveUid('', pass) : null;
  });
  const parsed = await Promise.all(messages.map((raw) => parseBody(raw)));
  await runInTransaction(context, async (ctx) => {
    await repo.storeFolderPass(ctx, account.id, folder.id, pass);
    for (const [i, raw] of messages.entries()) {
      const uid = landed[i];
      const id = uid !== null ? await repo.messageIdAt(ctx, folder.id, uid) : null;
      if (id !== null) await repo.storeMessageBody(ctx, id, raw, parsed[i]);
    }
  });
  const imported = landed.filter((u) => u !== null).length;
  const missing = messages.length - imported;
  logInfo(
    'messages',
    `imported ${imported} of ${messages.length} .eml file(s) into ${folder.name} (${account.name})`,
  );
  if (!missing) return { imported, warning: '' };
  logWarn(
    'messages',
    `import: ${missing} message(s) accepted by the server but not in ${folder.name} after the ` +
      `pass (APPENDUID: ${appendUids.map((u) => u ?? '-').join(', ')})`,
  );
  return {
    imported,
    // One whole text per count: a sentence built from English pieces cannot
    // be translated.
    warning:
      missing === 1
        ? context.t(
            'The server accepted the message, but it does not appear in this folder. This ' +
              'happens when the mailbox already holds the same message in another folder: ' +
              'Gmail, for one, keeps a single copy of each message. If it is still in the Trash ' +
              'or Spam, restore it from there, or delete it permanently first and import again.',
            "Le serveur a accepté le message, mais il n'apparaît pas dans ce dossier. Cela " +
              'arrive quand la boîte aux lettres contient déjà ce même message dans un autre ' +
              "dossier : Gmail, par exemple, ne garde qu'un seul exemplaire de chaque message. " +
              "S'il est encore dans la Corbeille ou les Pourriels, restaurez-le depuis là, ou " +
              'supprimez-le définitivement puis importez de nouveau.',
            'Der Server hat die Nachricht angenommen, aber sie erscheint nicht in diesem ' +
              'Ordner. Das passiert, wenn das Postfach dieselbe Nachricht schon in einem anderen ' +
              'Ordner hat: Gmail zum Beispiel behält nur eine Kopie jeder Nachricht. Wenn sie ' +
              'noch im Papierkorb oder im Spam-Ordner liegt, stelle sie von dort wieder her oder lösche ' +
              'sie zuerst endgültig und importiere sie erneut.',
            'El servidor aceptó el mensaje, pero no aparece en esta carpeta. Esto ocurre ' +
              'cuando el buzón ya contiene el mismo mensaje en otra carpeta: Gmail, por ' +
              'ejemplo, guarda una sola copia de cada mensaje. Si aún está en la Papelera o en ' +
              'Spam, restáuralo desde allí, o elimínalo definitivamente primero y vuelve a ' +
              'importarlo.',
            'サーバーはメッセージを受け付けましたが、このフォルダーに表示されません。メールボックスの別の' +
              'フォルダーに同じメッセージがすでにある場合に起こります（たとえばGmailは各メッセージを' +
              '1通だけ保持します）。まだごみ箱か迷惑メールにある場合は、そこから復元するか、先に完全に' +
              '削除してからもう一度インポートしてください。',
          )
        : context.t(
            `The server accepted ${missing} messages, but they do not appear in this folder. ` +
              'This happens when the mailbox already holds the same messages in another ' +
              'folder: Gmail, for one, keeps a single copy of each message. If they are still ' +
              'in the Trash or Spam, restore them from there, or delete them permanently first ' +
              'and import again.',
            `Le serveur a accepté ${missing} messages, mais ils n'apparaissent pas dans ce ` +
              'dossier. Cela arrive quand la boîte aux lettres contient déjà ces mêmes messages ' +
              "dans un autre dossier : Gmail, par exemple, ne garde qu'un seul exemplaire de " +
              "chaque message. S'ils sont encore dans la Corbeille ou les Pourriels, " +
              'restaurez-les depuis là, ou supprimez-les définitivement puis importez de nouveau.',
            `Der Server hat ${missing} Nachrichten angenommen, aber sie erscheinen nicht in ` +
              'diesem Ordner. Das passiert, wenn das Postfach dieselben Nachrichten schon in ' +
              'einem anderen Ordner hat: Gmail zum Beispiel behält nur eine Kopie jeder ' +
              'Nachricht. Wenn sie noch im Papierkorb oder im Spam-Ordner liegen, stelle sie von ' +
              'dort wieder her oder lösche sie zuerst endgültig und importiere sie erneut.',
            `El servidor aceptó ${missing} mensajes, pero no aparecen en esta carpeta. Esto ` +
              'ocurre cuando el buzón ya contiene los mismos mensajes en otra carpeta: Gmail, ' +
              'por ejemplo, guarda una sola copia de cada mensaje. Si aún están en la Papelera ' +
              'o en Spam, restáuralos desde allí, o elimínalos definitivamente primero y vuelve ' +
              'a importarlos.',
            `サーバーは${missing}通のメッセージを受け付けましたが、このフォルダーに表示されません。` +
              'メールボックスの別のフォルダーに同じメッセージがすでにある場合に起こります（たとえば' +
              'Gmailは各メッセージを1通だけ保持します）。まだごみ箱か迷惑メールにある場合は、' +
              'そこから復元するか、先に完全に削除してからもう一度インポートしてください。',
          ),
  };
}

// --- view an opened file -----------------------------------------------------

interface OpenEml {
  name: string;
  raw: Buffer;
  parsed: ParsedBody;
}

/**
 * The opened files, newest last. A handful at most: the viewer shows one at a
 * time and closes them.
 */
const MAX_OPEN = 20;
const opened = new Map<string, OpenEml>();

function openEmlOrThrow(context: ContextServer, token: string): OpenEml {
  const e = opened.get(token);
  if (!e) {
    throw new Error(
      context.t(
        'This message file is no longer open - open it again.',
        "Ce fichier de message n'est plus ouvert - ouvrez-le de nouveau.",
        'Diese Nachrichtendatei ist nicht mehr geöffnet - öffne sie erneut.',
        'Este archivo de mensaje ya no está abierto - vuelve a abrirlo.',
        'このメッセージファイルはもう開かれていません：もう一度開いてください。',
      ),
    );
  }
  return e;
}

/**
 * Open an .eml file for viewing: what the reading pane shows, plus a token for
 * the rest.
 */
export async function emlOpen(context: ContextServer, file: string) {
  const raw = readEml(context, file);
  const [head, parsed] = await Promise.all([parseHeaderBlock(raw, context), parseBody(raw)]);
  const token = crypto.randomBytes(12).toString('hex');
  opened.set(token, { name: path.basename(file), raw, parsed });
  while (opened.size > MAX_OPEN) opened.delete(opened.keys().next().value as string);
  logInfo('messages', `opened an .eml file (${raw.length} bytes)`);
  return {
    token,
    fileName: path.basename(file),
    subject: head.subject,
    sender: head.sender,
    recipients: head.recipients.length ? head.recipients : head.recipient ? [head.recipient] : [],
    cc: head.cc,
    replyTo: head.replyTo,
    sentDate: head.sentDate,
    bodyHtml: parsed.html,
    body: parsed.text,
    attachments: parsed.attachments.map(([partIndex, filename, mimeType, sizeBytes]) => ({
      id: partIndex,
      filename,
      mimeType,
      sizeBytes,
    })),
  };
}

/**
 * Forget an opened file (the viewer closed it).
 */
export function emlClose(token: string): void {
  opened.delete(token);
}

/**
 * The opened file's raw text, for the Source view (CRLF -> LF, like
 * message_source).
 */
export function emlSource(context: ContextServer, token: string): string {
  return openEmlOrThrow(context, token).raw.toString('utf8').replace(/\r\n/g, '\n');
}

async function emlAttachment(
  context: ContextServer,
  token: string,
  partIndex: number,
): Promise<[string, Buffer]> {
  const e = openEmlOrThrow(context, token);
  const meta = e.parsed.attachments.find(([i]) => i === partIndex);
  if (!meta) throw new Error(`no attachment part ${partIndex}`);
  return [meta[1], await attachmentBytes(e.raw, partIndex)];
}

/**
 * An attachment of the opened file as base64 (the inline image preview).
 */
export async function emlAttachmentContent(context: ContextServer, token: string, id: number) {
  return (await emlAttachment(context, token, id))[1].toString('base64');
}

/**
 * Open an attachment of the opened file with the OS default app (via a temp
 * file).
 */
export async function emlAttachmentOpen(context: ContextServer, token: string, id: number) {
  const [filename, bytes] = await emlAttachment(context, token, id);
  const file = path.join(appTempDir(), sanitizeFilename(filename));
  fs.writeFileSync(file, bytes);
  openWithDefaultApp(file);
}

/**
 * Save one attachment of the opened file where the user chose.
 */
export async function emlAttachmentDownload(
  context: ContextServer,
  token: string,
  id: number,
  target: string,
) {
  fs.writeFileSync(target, (await emlAttachment(context, token, id))[1]);
  return target;
}

/**
 * Save every attachment of the opened file into the folder the user chose.
 */
export async function emlAttachmentsDownloadAll(
  context: ContextServer,
  token: string,
  dir: string,
) {
  const e = openEmlOrThrow(context, token);
  for (const [partIndex, filename] of e.parsed.attachments) {
    fs.writeFileSync(
      path.join(dir, sanitizeFilename(filename)),
      await attachmentBytes(e.raw, partIndex),
    );
  }
  return dir;
}
