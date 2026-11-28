// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// accountsRepository.ts - SQL for mail accounts and their identities (send-from
// addresses).
// SQL only (context first); validation + secrets live in accountsService.ts.
//==============================================================================

import type { ContextServer } from '../context';
import { execute, getRow, getRows } from '../dbUtils';
import { nowSecs } from '../time';

/**
 * One sendable address of an account. An alias is an identity, NEVER a second
 * account.
 */
export interface Identity {
  id: number;
  accountId: number;
  email: string;
  displayName: string;
  replyTo: string;
  signature: string;
  isDefault: boolean;
}

/**
 * What the frontend sees. No secret fields: they never leave the backend.
 */
export interface Account {
  id: number;
  name: string;
  authMethod: 'password' | 'oauth2';
  server: string;
  port: number;
  username: string;
  smtpServer: string;
  smtpPort: number;
  oauthClientId: string;
  autoSync: boolean;
  serverSavesSent: boolean;
  identities: Identity[];
}

export interface IdentityInput {
  id?: number | null;
  email: string;
  displayName?: string;
  replyTo?: string;
  signature?: string;
  isDefault?: boolean;
}

/**
 * The editable fields of an account (create + update). Secrets are plaintext
 * from the UI.
 */
export interface AccountInput {
  name: string;
  authMethod: string;
  server: string;
  port: number;
  username: string;
  smtpServer: string;
  smtpPort: number;
  password: string | null;
  oauthClientId: string;
  oauthClientSecret: string | null;
  autoSync: boolean;
  identities: IdentityInput[];
}

const ACCOUNT_COLS = `id, name, auth_method, server, port, username, smtp_server, smtp_port,
  oauth_client_id, auto_sync, server_saves_sent`;

interface AccountRow {
  id: number;
  name: string;
  auth_method: string;
  server: string;
  port: number;
  username: string;
  smtp_server: string;
  smtp_port: number;
  oauth_client_id: string;
  auto_sync: number;
  server_saves_sent: number;
}

interface IdentityRow {
  id: number;
  account_id: number;
  email: string;
  display_name: string;
  reply_to: string;
  signature: string;
  is_default: number;
}

function mapAccount(r: AccountRow): Account {
  return {
    id: r.id,
    name: r.name,
    authMethod: r.auth_method === 'oauth2' ? 'oauth2' : 'password',
    server: r.server,
    port: r.port,
    username: r.username,
    smtpServer: r.smtp_server,
    smtpPort: r.smtp_port,
    oauthClientId: r.oauth_client_id,
    autoSync: !!r.auto_sync,
    serverSavesSent: !!r.server_saves_sent,
    identities: [],
  };
}

/**
 * An account's identities, default first then in display order.
 */
async function identitiesFor(context: ContextServer, accountId: number): Promise<Identity[]> {
  const rows = await getRows<IdentityRow>(
    context,
    `SELECT id, account_id, email, display_name, reply_to, signature, is_default
     FROM identities WHERE account_id = ? ORDER BY is_default DESC, sort_order, id`,
    [accountId],
  );
  return rows.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    email: r.email,
    displayName: r.display_name,
    replyTo: r.reply_to,
    signature: r.signature,
    isDefault: !!r.is_default,
  }));
}

/**
 * All accounts, in creation order, each with its identities.
 */
export async function listAccounts(context: ContextServer): Promise<Account[]> {
  const rows = await getRows<AccountRow>(
    context,
    `SELECT ${ACCOUNT_COLS} FROM accounts ORDER BY id`,
  );
  const accounts = rows.map(mapAccount);
  for (const a of accounts) a.identities = await identitiesFor(context, a.id);
  return accounts;
}

export async function getAccount(context: ContextServer, id: number): Promise<Account | null> {
  const r = await getRow<AccountRow>(context, `SELECT ${ACCOUNT_COLS} FROM accounts WHERE id = ?`, [
    id,
  ]);
  if (!r) return null;
  const a = mapAccount(r);
  a.identities = await identitiesFor(context, id);
  return a;
}

/**
 * Write an account's identity set to match `input` exactly: rows with an `id`
 * are updated, new ones inserted, stored rows missing from `input` deleted.
 * Blank emails are dropped; an empty result seeds one identity from the IMAP
 * login so no account is left unable to send. Exactly one row ends up the
 * default.
 */
async function replaceIdentities(
  context: ContextServer,
  accountId: number,
  input: IdentityInput[],
  fallbackEmail: string,
  fallbackName: string,
): Promise<void> {
  const kept = (input ?? []).filter((i) => (i.email ?? '').trim() !== '');
  const defaultAt = Math.max(
    0,
    kept.findIndex((i) => i.isDefault),
  );
  const keepIds = new Set(
    kept.map((i) => i.id).filter((id): id is number => typeof id === 'number'),
  );
  const stored = await getRows<{ id: number }>(
    context,
    'SELECT id FROM identities WHERE account_id = ?',
    [accountId],
  );
  for (const r of stored) {
    if (!keepIds.has(r.id)) await execute(context, 'DELETE FROM identities WHERE id = ?', [r.id]);
  }
  if (kept.length === 0) {
    if (!fallbackEmail.trim()) return;
    await execute(
      context,
      `INSERT INTO identities (account_id, email, display_name, is_default, created_at)
       VALUES (?, ?, ?, 1, ?)`,
      [accountId, fallbackEmail.trim(), fallbackName, nowSecs()],
    );
    return;
  }
  for (const [pos, item] of kept.entries()) {
    const isDefault = pos === defaultAt ? 1 : 0;
    const values = [
      item.email.trim(),
      (item.displayName ?? '').trim(),
      (item.replyTo ?? '').trim(),
      item.signature ?? '',
      isDefault,
      pos,
    ];
    if (typeof item.id === 'number') {
      await execute(
        context,
        `UPDATE identities SET email = ?, display_name = ?, reply_to = ?, signature = ?,
           is_default = ?, sort_order = ? WHERE id = ? AND account_id = ?`,
        [...values, item.id, accountId],
      );
    } else {
      await execute(
        context,
        `INSERT INTO identities (email, display_name, reply_to, signature, is_default, sort_order,
           account_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [...values, accountId, nowSecs()],
      );
    }
  }
}

/**
 * Insert an account (secrets already sealed) and return it.
 */
export async function insertAccount(
  context: ContextServer,
  input: AccountInput,
  encPassword: string,
  encOauth: string,
): Promise<Account> {
  const inserted = await getRow<{ id: number }>(
    context,
    `INSERT INTO accounts (name, auth_method, server, port, username, smtp_server, smtp_port,
       enc_password, oauth_client_id, enc_oauth, auto_sync, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [
      input.name,
      input.authMethod,
      input.server,
      input.port,
      input.username,
      input.smtpServer,
      input.smtpPort,
      encPassword,
      input.oauthClientId,
      encOauth,
      input.autoSync ? 1 : 0,
      nowSecs(),
    ],
  );
  const id = inserted!.id;
  await replaceIdentities(context, id, input.identities, input.username, input.name);
  return (await getAccount(context, id))!;
}

/**
 * Update an account; a null secret = keep the stored ciphertext.
 */
export async function updateAccount(
  context: ContextServer,
  id: number,
  input: AccountInput,
  encPassword: string | null,
  encOauth: string | null,
): Promise<Account> {
  const updated = await getRow<{ id: number }>(
    context,
    `UPDATE accounts SET name = ?, auth_method = ?, server = ?, port = ?, username = ?,
       smtp_server = ?, smtp_port = ?, oauth_client_id = ?, auto_sync = ? WHERE id = ? RETURNING id`,
    [
      input.name,
      input.authMethod,
      input.server,
      input.port,
      input.username,
      input.smtpServer,
      input.smtpPort,
      input.oauthClientId,
      input.autoSync ? 1 : 0,
      id,
    ],
  );
  if (!updated) throw new Error(`no account with id ${id}`);
  if (encPassword !== null) {
    await execute(context, 'UPDATE accounts SET enc_password = ? WHERE id = ?', [encPassword, id]);
  }
  if (encOauth !== null) {
    await execute(context, 'UPDATE accounts SET enc_oauth = ? WHERE id = ?', [encOauth, id]);
  }
  await replaceIdentities(context, id, input.identities, input.username, input.name);
  return (await getAccount(context, id))!;
}

export async function deleteAccount(context: ContextServer, id: number): Promise<void> {
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM accounts WHERE id = ? RETURNING id',
    [id],
  );
  if (!deleted) throw new Error(`no account with id ${id}`);
}

/**
 * The ONLY writer of server_saves_sent (auto-learned, never part of
 * AccountInput).
 */
export async function setServerSavesSent(
  context: ContextServer,
  id: number,
  on: boolean,
): Promise<void> {
  await execute(context, 'UPDATE accounts SET server_saves_sent = ? WHERE id = ?', [
    on ? 1 : 0,
    id,
  ]);
}

export async function setEncOauth(
  context: ContextServer,
  id: number,
  encOauth: string,
): Promise<void> {
  await execute(context, 'UPDATE accounts SET enc_oauth = ? WHERE id = ?', [encOauth, id]);
}

/**
 * The stored ciphertexts ('' = none), or null for an unknown account.
 */
export async function getAccountSecrets(
  context: ContextServer,
  id: number,
): Promise<{ encPassword: string; encOauth: string } | null> {
  const r = await getRow<{ enc_password: string; enc_oauth: string }>(
    context,
    'SELECT enc_password, enc_oauth FROM accounts WHERE id = ?',
    [id],
  );
  return r ? { encPassword: r.enc_password, encOauth: r.enc_oauth } : null;
}
