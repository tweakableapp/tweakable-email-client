// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// db.ts - the app's own SQLite database (data.db), on node:sqlite.
//
// The app's database, owned by the app and reshaped with the assistant -
// distinct from the core's own core.db. node:sqlite is built into the bundled
// node, so there is no native module to rebuild.
//
// data.db lives in the app folder, so the whole app - code + data - stays one
// movable folder. The app's main process (electron/main.cjs) starts this server
// with TWEAKABLE_APP_DIR, which the core sets to the app folder. Without it
// (`vite preview`, a bare `node build`, a run without the core), the working
// directory is used.
//
// getDbClient(context) is the single choke point every query goes through: the
// transaction's connection inside runInTransaction, the shared one otherwise
// (dbUtils.ts takes care of the turns).
//==============================================================================

import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { ContextServer } from './context';

let db: DatabaseSync | null = null;

/**
 * Numbered, forward-only migrations, each run once in order and recorded in
 * _migrations. A new migration takes the next id. This one holds the whole
 * schema under id 3, so a database that already has migrations 1 to 3 (the same
 * schema, built in three steps) applies nothing.
 */
const MIGRATIONS = [
  {
    id: 3,
    name: 'initial_schema',
    sql: `
      -- Small app state as key -> text value: the UI layout blob, the language, the vault's public
      -- parameters (salt / verifier / version, see vault/vault.ts), the main send-from, the message
      -- font, the tray preference, ...
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- The mail store. Times are unix SECONDS.
      --
      -- 'accounts': one row per mail account; enc_password / enc_oauth are vault ciphertext, never
      -- plaintext. 'identities' = the addresses an account may send FROM (an alias is an identity,
      -- never a second account). 'folders' + 'messages' + 'attachments' are filled by the IMAP sync;
      -- a message is keyed by (account_id, folder_id, uid). 'raw' = the verbatim BODY[] bytes, NULL
      -- until the message is first opened; attachment BYTES are never stored (re-decoded from raw).
      CREATE TABLE accounts (
        id                INTEGER PRIMARY KEY,
        name              TEXT NOT NULL,
        auth_method       TEXT NOT NULL DEFAULT 'password',
        server            TEXT NOT NULL DEFAULT '',
        port              INTEGER NOT NULL DEFAULT 993,
        username          TEXT NOT NULL DEFAULT '',
        smtp_server       TEXT NOT NULL DEFAULT '',
        smtp_port         INTEGER NOT NULL DEFAULT 465,
        enc_password      TEXT NOT NULL DEFAULT '',
        oauth_client_id   TEXT NOT NULL DEFAULT '',
        enc_oauth         TEXT NOT NULL DEFAULT '',
        auto_sync         INTEGER NOT NULL DEFAULT 1,
        -- 1 = the server files its own copy of every SMTP send into Sent, so the app must not
        -- upload one too. Auto-learned only (no UI); the account dialog never writes it.
        server_saves_sent INTEGER NOT NULL DEFAULT 0,
        created_at        INTEGER NOT NULL
      );

      CREATE TABLE identities (
        id           INTEGER PRIMARY KEY,
        account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        email        TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        reply_to     TEXT NOT NULL DEFAULT '',
        signature    TEXT NOT NULL DEFAULT '',
        is_default   INTEGER NOT NULL DEFAULT 0,
        sort_order   INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX idx_identities_account ON identities(account_id);

      -- The address book (people the user writes TO). Purely local.
      CREATE TABLE contacts (
        id           INTEGER PRIMARY KEY,
        display_name TEXT NOT NULL DEFAULT '',
        email        TEXT NOT NULL,
        notes        TEXT NOT NULL DEFAULT '',
        created_at   INTEGER NOT NULL
      );

      -- Every address the user has sent mail to (auto-built by the send path), an implicit
      -- spam-rescue trust signal. May hold a bare DOMAIN too. Pruned when the sender is marked Spam.
      CREATE TABLE known_addresses (
        id           INTEGER PRIMARY KEY,
        email        TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        last_sent    INTEGER NOT NULL DEFAULT 0,
        created_at   INTEGER NOT NULL
      );

      -- Addresses / domains whose new Inbox mail is moved to Spam on sync. A block wins over trust.
      CREATE TABLE blocked_senders (
        id           INTEGER PRIMARY KEY,
        email        TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        created_at   INTEGER NOT NULL
      );

      -- Subscribed RSS / Atom / JSON feeds. last_fetched backs the 30-minute guard; etag +
      -- last_modified are the HTTP conditional-GET validators.
      CREATE TABLE feeds (
        id            INTEGER PRIMARY KEY,
        name          TEXT NOT NULL DEFAULT '',
        url           TEXT NOT NULL,
        last_fetched  INTEGER NOT NULL DEFAULT 0,
        etag          TEXT NOT NULL DEFAULT '',
        last_modified TEXT NOT NULL DEFAULT '',
        created_at    INTEGER NOT NULL
      );

      -- One feed entry, keyed (feed_id, guid) so a re-fetch is idempotent. The whole content is
      -- stored at fetch time (no lazy per-item download). unread is local-only.
      CREATE TABLE feed_items (
        id           INTEGER PRIMARY KEY,
        feed_id      INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
        guid         TEXT NOT NULL,
        title        TEXT NOT NULL DEFAULT '',
        author       TEXT NOT NULL DEFAULT '',
        link         TEXT NOT NULL DEFAULT '',
        content_html TEXT NOT NULL DEFAULT '',
        published    INTEGER NOT NULL DEFAULT 0,
        unread       INTEGER NOT NULL DEFAULT 1,
        created_at   INTEGER NOT NULL,
        UNIQUE (feed_id, guid)
      );
      CREATE INDEX idx_feed_items_feed ON feed_items(feed_id);
      CREATE INDEX idx_feed_items_published ON feed_items(published);

      -- One row per server mailbox. role = what the folder pane groups by (inbox | sent | drafts |
      -- backup | spam | trash, '' for none). special_use = 1 when the role is authoritative
      -- (INBOX / a SPECIAL-USE attribute), 0 for a name guess. highest_mod_seq = the CONDSTORE
      -- high-water mark of the last sync (0 = unknown), for the cheap poll.
      CREATE TABLE folders (
        id              INTEGER PRIMARY KEY,
        account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name            TEXT NOT NULL,
        role            TEXT NOT NULL DEFAULT '',
        uid_validity    INTEGER NOT NULL DEFAULT 0,
        uid_next        INTEGER NOT NULL DEFAULT 0,
        highest_mod_seq INTEGER NOT NULL DEFAULT 0,
        last_sync       INTEGER NOT NULL DEFAULT 0,
        special_use     INTEGER NOT NULL DEFAULT 0,
        UNIQUE (account_id, name)
      );
      CREATE INDEX idx_folders_account ON folders(account_id);

      -- A synced message. internal_date = the server's INTERNALDATE (the sort key, never the
      -- spoofable Date: header, kept separately as sent_date). recipients / cc are newline-joined.
      CREATE TABLE messages (
        id              INTEGER PRIMARY KEY,
        account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        folder_id       INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
        uid             INTEGER NOT NULL,
        message_id      TEXT NOT NULL DEFAULT '',
        sender          TEXT NOT NULL DEFAULT '',
        recipient       TEXT NOT NULL DEFAULT '',
        recipients      TEXT NOT NULL DEFAULT '',
        cc              TEXT NOT NULL DEFAULT '',
        reply_to        TEXT NOT NULL DEFAULT '',
        subject         TEXT NOT NULL DEFAULT '',
        internal_date   INTEGER NOT NULL DEFAULT 0,
        sent_date       INTEGER NOT NULL DEFAULT 0,
        unread          INTEGER NOT NULL DEFAULT 0,
        flagged         INTEGER NOT NULL DEFAULT 0,
        size_bytes      INTEGER NOT NULL DEFAULT 0,
        has_attachments INTEGER NOT NULL DEFAULT 0,
        body            TEXT NOT NULL DEFAULT '',
        body_html       TEXT NOT NULL DEFAULT '',
        raw             BLOB,
        created_at      INTEGER NOT NULL,
        UNIQUE (account_id, folder_id, uid)
      );
      CREATE INDEX idx_messages_date ON messages(internal_date);
      CREATE INDEX idx_messages_folder ON messages(folder_id, uid);

      -- One non-body MIME part of a message. part_index = its position in the parsed attachment
      -- list - the handle used to re-extract its bytes from messages.raw.
      CREATE TABLE attachments (
        id         INTEGER PRIMARY KEY,
        message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        part_index INTEGER NOT NULL DEFAULT 0,
        filename   TEXT NOT NULL DEFAULT '',
        mime_type  TEXT NOT NULL DEFAULT '',
        size_bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_attachments_message ON attachments(message_id);

      -- Per-sender display permissions: remote_images = this sender's messages may load remote
      -- images. The key is a bare lowercased address OR a bare domain. No row = blocked.
      CREATE TABLE sender_permissions (
        email         TEXT PRIMARY KEY,
        remote_images INTEGER NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL
      );
    `,
  },
];

/**
 * The app folder that holds data.db: TWEAKABLE_APP_DIR (set by the core), else
 * the working directory (a run without the core starts the server from the app
 * folder).
 */
function appDataDir(): string {
  return process.env.TWEAKABLE_APP_DIR || process.cwd();
}

/**
 * Open the database, register the custom SQL functions, then run pending
 * migrations. Lazily called on first query.
 */
function open(): DatabaseSync {
  const file = path.join(appDataDir(), 'data.db');
  const database = new DatabaseSync(file);
  // busy_timeout: another process may hold the file's write lock for a moment
  // (a second copy of the app, a backup tool): wait up to 5 s for it instead of
  // failing at once with "database is locked" (node:sqlite's default timeout is
  // 0). It is what lets BEGIN IMMEDIATE wait its turn (dbUtils.ts).
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  registerFunctions(database);
  runMigrations(database);
  return database;
}

/**
 * lower_unicode(text): a Unicode-aware lowercaser. SQLite's built-in lower() /
 * LIKE only fold ASCII A-Z, so message search and the list orderings use this
 * one to fold the case of accented letters and every non-ASCII alphabet (É ->
 * é). NULL passes through. Per-connection (not stored in the file).
 */
function registerFunctions(database: DatabaseSync): void {
  database.function('lower_unicode', { deterministic: true }, (value: unknown) =>
    value == null ? null : String(value).toLowerCase(),
  );
}

/**
 * The db connection to use for a query: the transaction's inside
 * runInTransaction(), otherwise the shared one (opened, and migrated, on first
 * use).
 */
export function getDbClient(context: ContextServer): DatabaseSync {
  const tx = context.getTransactionalDbClient();
  if (tx) return tx;
  if (!db) db = open();
  return db;
}

/**
 * Close the shared connection (the next query opens it again). For tests that
 * delete their throwaway database folder afterwards: Windows refuses to delete
 * a file that is still open.
 */
export function closeDb(): void {
  db?.close();
  db = null;
}

/**
 * Apply any migrations whose id is newer than the last one recorded.
 */
function runMigrations(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
  const row = database.prepare('SELECT MAX(id) AS max FROM _migrations').get() as {
    max: number | null;
  } | null;
  const current = row?.max ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.id <= current) continue;
    database.exec('BEGIN');
    try {
      database.exec(migration.sql);
      database
        .prepare('INSERT INTO _migrations (id, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.id, migration.name, Date.now());
      database.exec('COMMIT');
    } catch (err) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Nothing to roll back - surface the original error.
      }
      throw err;
    }
  }
}
