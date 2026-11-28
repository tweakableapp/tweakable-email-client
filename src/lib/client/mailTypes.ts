// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailTypes.ts - the main screen's shapes for a message and an account, as the
// backend's messages_list / message_body / accounts_list commands return them.
//==============================================================================

/**
 * Messages come from the local `messages` table, filled by the IMAP sync (the
 * "Update" button). The list shows attachment / subject / sender / date;
 * `internalDate` is unix seconds (the server's INTERNALDATE, the sort
 * key), formatted by the page for display.
 *
 * The sync stores HEADERS ONLY, so `body`/`bodyHtml`/`attachments` are empty
 * until a message is opened: selecting a row calls `message_body`, which
 * fetches the raw message once and caches it (`bodyLoaded` says which state a
 * row is in). `hasAttachments` comes from the headers, so the paperclip shows
 * before anything is downloaded.
 */
export type Attachment = {
  id: number;
  filename: string;
  mimeType: string;
  sizeBytes: number;
};
export type Message = {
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
  /**
   * The HTML alternative body, if any (empty = plain-text only). When present
   * the reading pane prefers it, rendered in a sandboxed script-free frame.
   */
  bodyHtml: string;
  attachments: Attachment[];
};

/**
 * An account as the folder tree needs it: `identities` is carried for the alias
 * count, and its addresses drive reply-all self-exclusion (replyPrefill.ts).
 */
export type TreeAccount = {
  id: number;
  name: string;
  username: string;
  identities?: { id: number; email: string; isDefault?: boolean }[];
};

/**
 * One unread total from `unread_counts`: per (role, account); for the `feeds`
 * role, `accountId` carries the feed id (feeds have no per-account split).
 */
export type UnreadCount = { role: string; accountId: number; count: number };
