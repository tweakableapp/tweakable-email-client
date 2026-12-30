// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// commands.ts - the backend's command table: the page calls `invoke('<name>',
// args)` (src/lib/client/backend.ts), which POSTs to /api/cmd/<name>, which
// runs the handler here with a fresh ContextServer first. A handler returns
// plain JSON; a thrown Error becomes a 400 whose message the page shows.
//
// To add a backend action: write it in a service (context first,
// runInTransaction for its writes, every database call awaited), then add one
// line here.
//==============================================================================

import fs from 'node:fs';
import type { ContextServer } from './context';
import { logError, logInfo, logWarn } from './log';
import { getSetting, upsertSetting } from './settings/settingsRepository';
import * as accounts from './accounts/accountsService';
import * as book from './addressBook/addressBookService';
import * as bookRepo from './addressBook/addressBookRepository';
import * as feeds from './feeds/feedsService';
import * as msgs from './mail/messageService';
import * as eml from './mail/emlService';
import { syncRun, syncStop } from './mail/syncService';
import { saveDraft, sendMessage } from './mail/sendService';
import { senderScopes } from './mail/senders';
import { decodeImageSource, stashImage, takeImage } from './mail/imgproxy';
import { registerInlineImage } from './mail/inlineImages';
import { appTempDir, fileInfos, openExternalUrl, openWithDefaultApp } from './sys';
import { sanitizeFilename } from './mail/mimeParse';
import * as vault from './vault/vault';
import path from 'node:path';

type Handler = (context: ContextServer, args: any) => unknown;

const num = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`not a number: ${v}`);
  return n;
};
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const str = (v: unknown): string => String(v ?? '');
const absPath = (v: unknown): string => {
  const p = str(v);
  if (!path.isAbsolute(p)) throw new Error('a full file path is required');
  return p;
};

export const COMMANDS: Record<string, Handler> = {
  /**
   * --- settings (small key -> value strings) ---
   */
  settings_get: (c, a) => getSetting(c, str(a.key)),
  settings_set: (c, a) => upsertSetting(c, str(a.key), str(a.value)),

  /**
   * --- accounts ---
   */
  accounts_list: (c) => accounts.accountsList(c),
  account_create: (c, a) => accounts.accountCreate(c, a.input),
  account_update: (c, a) => accounts.accountUpdate(c, num(a.id), a.input),
  account_delete: (c, a) => accounts.accountDelete(c, num(a.id)),
  account_test_connection: (c, a) => accounts.accountTestConnection(c, numOrNull(a.id), a.input),
  account_test_smtp: (c, a) => accounts.accountTestSmtp(c, numOrNull(a.id), a.input),

  /**
   * --- vault ---
   */
  vault_status: (c) => vault.vaultStatus(c),
  vault_setup: async (c, a) => {
    await vault.setupVault(c, str(a.masterPassword));
    logInfo('vault', 'master password set (vault created)');
  },
  vault_unlock: async (c, a) => {
    await vault.unlockVault(c, str(a.masterPassword));
    logInfo('vault', 'unlocked with the master password');
  },

  /**
   * --- address book + sender lists ---
   */
  contacts_list: (c) => bookRepo.listContacts(c),
  contact_create: (c, a) => book.contactCreate(c, a.input),
  contact_update: (c, a) => book.contactUpdate(c, num(a.id), a.input),
  contact_delete: (c, a) => book.contactDelete(c, num(a.id)),
  contacts_import_tb_csv: (c, a) => book.contactsImportTbCsv(c, absPath(a.path)),
  known_addresses_list: (c) => bookRepo.listKnownAddresses(c),
  known_address_create: (c, a) => book.knownAddressCreate(c, a.input),
  known_address_update: (c, a) => book.knownAddressUpdate(c, num(a.id), a.input),
  known_address_delete: (c, a) => book.knownAddressDelete(c, num(a.id)),
  known_address_forget: async (c, a) => {
    await bookRepo.forgetKnownAddress(c, str(a.email));
  },
  blocked_senders_list: (c) => bookRepo.listBlockedSenders(c),
  blocked_sender_create: (c, a) => book.blockedSenderCreate(c, a.input),
  blocked_sender_update: (c, a) => book.blockedSenderUpdate(c, num(a.id), a.input),
  blocked_sender_delete: (c, a) => book.blockedSenderDelete(c, num(a.id)),
  blocked_sender_forget: async (c, a) => {
    await bookRepo.forgetBlockedSender(c, str(a.email));
  },
  sender_remote_images: (c, a) => bookRepo.senderRemoteImages(c, str(a.email)),
  sender_scopes: (_c, a) => senderScopes(str(a.email)),
  sender_set_remote_images: (c, a) => book.senderSetRemoteImages(c, str(a.email), !!a.allow),

  /**
   * --- feeds ---
   */
  feeds_list: (c) => feeds.feedsList(c),
  feed_create: (c, a) => feeds.feedCreate(c, a.input),
  feed_update: (c, a) => feeds.feedUpdate(c, num(a.id), a.input),
  feed_delete: (c, a) => feeds.feedDelete(c, num(a.id)),
  feeds_refresh: (c, a) => feeds.feedsRefresh(c, numOrNull(a.feedId), !!a.force),
  feed_items_list: (c, a) =>
    feeds.feedItemsList(c, numOrNull(a.feedId), a.limit ? num(a.limit) : 500),
  feed_item_set_read: (c, a) => feeds.feedItemSetRead(c, num(a.id), !!a.read),
  feed_mark_all_read: (c, a) => feeds.feedMarkAllRead(c, numOrNull(a.feedId)),

  /**
   * --- mail ---
   */
  sync_run: (c, a) => syncRun(c, numOrNull(a.accountId), !!a.autoOnly),
  sync_stop: () => syncStop(),
  messages_list: (c, a) =>
    msgs.messagesList(
      c,
      a.role ? str(a.role) : null,
      numOrNull(a.accountId),
      a.query ? str(a.query) : null,
      a.limit ? num(a.limit) : null,
    ),
  unread_counts: (c) => msgs.unreadCounts(c),
  message_body: (c, a) => msgs.messageBody(c, num(a.id)),
  message_source: (c, a) => msgs.messageSource(c, num(a.id)),
  message_set_read: (c, a) => msgs.messageSetRead(c, num(a.id), !!a.read),
  mark_folder_read: (c, a) => msgs.markFolderRead(c, str(a.role), numOrNull(a.accountId)),
  message_delete: (c, a) => msgs.messageDelete(c, num(a.id)),
  message_move: (c, a) => msgs.messageMove(c, num(a.id), str(a.role)),
  folder_empty: (c, a) => msgs.folderEmpty(c, str(a.role), numOrNull(a.accountId)),

  /**
   * --- attachments ---
   */
  attachment_content: (c, a) => msgs.attachmentContent(c, num(a.id)),
  attachment_open: (c, a) => msgs.attachmentOpen(c, num(a.id)),
  attachment_download: (c, a) => msgs.attachmentDownload(c, num(a.id), absPath(a.path)),
  attachments_download_all: (c, a) =>
    msgs.attachmentsDownloadAll(c, num(a.messageId), absPath(a.dir)),
  forward_attachments: (c, a) => msgs.forwardAttachments(c, num(a.messageId)),

  /**
   * --- .eml files (emlService): save a message, import files into a folder,
   *     view an opened file
   */
  message_eml_name: (c, a) => eml.messageEmlName(c, num(a.id)),
  message_save_eml: (c, a) => eml.messageSaveEml(c, num(a.id), absPath(a.path)),
  folder_import_eml: (c, a) =>
    eml.importEml(
      c,
      str(a.role),
      num(a.accountId),
      (Array.isArray(a.paths) ? a.paths : []).map(absPath),
    ),
  eml_open: (c, a) => eml.emlOpen(c, absPath(a.path)),
  eml_close: (_c, a) => eml.emlClose(str(a.token)),
  eml_source: (c, a) => eml.emlSource(c, str(a.token)),
  eml_import: (c, a) => eml.importOpenEml(c, str(a.token), str(a.role), num(a.accountId)),
  eml_attachment_content: (c, a) => eml.emlAttachmentContent(c, str(a.token), num(a.id)),
  eml_attachment_open: (c, a) => eml.emlAttachmentOpen(c, str(a.token), num(a.id)),
  eml_attachment_download: (c, a) =>
    eml.emlAttachmentDownload(c, str(a.token), num(a.id), absPath(a.path)),
  eml_attachments_download_all: (c, a) =>
    eml.emlAttachmentsDownloadAll(c, str(a.token), absPath(a.dir)),

  /**
   * --- compose ---
   */
  send_message: (c, a) => sendMessage(c, a.request),
  save_draft: (c, a) => saveDraft(c, a.request),
  /**
   * Files opened with the app (a file manager's "Open with") -> new-message
   * attachments.
   */
  file_infos: (_c, a) => fileInfos((Array.isArray(a.paths) ? a.paths : []).map(absPath)),

  /**
   * An oversized inline image of the message about to be shown: kept in memory
   * and served back to the frame at /api/inline-image?t=<token> (see
   * mail/inlineImages.ts).
   */
  inline_image_register: (_c, a) => ({ token: registerInlineImage(str(a.url)) }),

  /**
   * --- a right-clicked image in the message frame ---
   */
  image_prepare: async (c, a) => {
    const [bytes, name] = await decodeImageSource(c, str(a.url));
    return { token: stashImage(bytes), name };
  },
  image_save: (c, a) => {
    const target = absPath(a.path);
    fs.writeFileSync(target, takeImage(c, str(a.token)));
    logInfo('image', 'saved an image');
    return target;
  },
  image_open: async (c, a) => {
    const [bytes, name] = await decodeImageSource(c, str(a.url));
    const file = path.join(appTempDir(), sanitizeFilename(name));
    fs.writeFileSync(file, bytes);
    openWithDefaultApp(file);
  },

  /**
   * --- misc ---
   */
  open_url: (_c, a) => openExternalUrl(str(a.url)),
  /**
   * The page logs its own errors into the backend's output (which the core
   * keeps for the assistant).
   */
  logs_add: (_c, a) => {
    const line = `${str(a.source) || 'ui'}`;
    const level = str(a.level);
    if (level === 'error') logError(line, str(a.message));
    else if (level === 'warn') logWarn(line, str(a.message));
    else logInfo(line, str(a.message));
  },
};
