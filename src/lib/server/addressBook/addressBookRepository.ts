// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// addressBookRepository.ts - SQL for the purely local sender lists: the
// Contacts address book, the auto-built known addresses (the spam-rescue trust
// list), the blocked senders and the per-sender remote-image permissions. Keys
// of the last three are normalized (senders.normalizeSender) and may be a bare
// domain.
//==============================================================================

import type { ContextServer } from '../context';
import { execute, getRow, getRows } from '../dbUtils';
import { nowSecs } from '../time';
import { normalizeSender, senderKeys } from '../mail/senders';

export interface Contact {
  id: number;
  displayName: string;
  email: string;
  notes: string;
}

export interface KnownAddress {
  id: number;
  email: string;
  displayName: string;
  lastSent: number;
}

export interface BlockedSender {
  id: number;
  email: string;
  displayName: string;
}

// --- contacts ----------------------------------------------------------------

interface ContactRow {
  id: number;
  display_name: string;
  email: string;
  notes: string;
}

const mapContact = (r: ContactRow): Contact => ({
  id: r.id,
  displayName: r.display_name,
  email: r.email,
  notes: r.notes,
});

export async function listContacts(context: ContextServer): Promise<Contact[]> {
  const rows = await getRows<ContactRow>(
    context,
    `SELECT id, display_name, email, notes FROM contacts
     ORDER BY lower_unicode(display_name), lower_unicode(email)`,
  );
  return rows.map(mapContact);
}

async function getContact(context: ContextServer, id: number): Promise<Contact> {
  const row = await getRow<ContactRow>(
    context,
    'SELECT id, display_name, email, notes FROM contacts WHERE id = ?',
    [id],
  );
  return mapContact(row!);
}

export async function insertContact(
  context: ContextServer,
  c: Omit<Contact, 'id'>,
): Promise<Contact> {
  const inserted = await getRow<{ id: number }>(
    context,
    'INSERT INTO contacts (display_name, email, notes, created_at) VALUES (?, ?, ?, ?) RETURNING id',
    [c.displayName, c.email, c.notes, nowSecs()],
  );
  return getContact(context, inserted!.id);
}

export async function updateContact(
  context: ContextServer,
  id: number,
  c: Omit<Contact, 'id'>,
): Promise<Contact> {
  const updated = await getRow<{ id: number }>(
    context,
    'UPDATE contacts SET display_name = ?, email = ?, notes = ? WHERE id = ? RETURNING id',
    [c.displayName, c.email, c.notes, id],
  );
  if (!updated) throw new Error(`no contact with id ${id}`);
  return getContact(context, id);
}

export async function deleteContact(context: ContextServer, id: number): Promise<void> {
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM contacts WHERE id = ? RETURNING id',
    [id],
  );
  if (!deleted) throw new Error(`no contact with id ${id}`);
}

/**
 * Bulk-insert contacts, skipping any whose email (case-folded) is empty or
 * already known - stored, or earlier in the same batch. Returns [imported,
 * skipped].
 */
export async function importContacts(
  context: ContextServer,
  entries: Omit<Contact, 'id'>[],
): Promise<[number, number]> {
  const stored = await getRows<{ email: string }>(context, 'SELECT email FROM contacts');
  const seen = new Set(stored.map((r) => String(r.email).trim().toLowerCase()));
  let imported = 0;
  let skipped = 0;
  const now = nowSecs();
  for (const e of entries) {
    const email = e.email.trim();
    const key = email.toLowerCase();
    if (!email || seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);
    await execute(
      context,
      'INSERT INTO contacts (display_name, email, notes, created_at) VALUES (?, ?, ?, ?)',
      [e.displayName.trim(), email, e.notes.trim(), now],
    );
    imported++;
  }
  return [imported, skipped];
}

// --- known addresses ---------------------------------------------------------

interface KnownRow {
  id: number;
  email: string;
  display_name: string;
  last_sent: number;
}

const mapKnown = (r: KnownRow): KnownAddress => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
  lastSent: r.last_sent,
});

export async function listKnownAddresses(context: ContextServer): Promise<KnownAddress[]> {
  const rows = await getRows<KnownRow>(
    context,
    `SELECT id, email, display_name, last_sent FROM known_addresses
     ORDER BY last_sent DESC, lower_unicode(email)`,
  );
  return rows.map(mapKnown);
}

async function knownByEmail(context: ContextServer, email: string): Promise<KnownAddress> {
  const row = await getRow<KnownRow>(
    context,
    'SELECT id, email, display_name, last_sent FROM known_addresses WHERE email = ?',
    [email],
  );
  return mapKnown(row!);
}

/**
 * The id of the known address stored under `email`, or null.
 */
export async function knownAddressIdByEmail(
  context: ContextServer,
  email: string,
): Promise<number | null> {
  const row = await getRow<{ id: number }>(
    context,
    'SELECT id FROM known_addresses WHERE email = ?',
    [email],
  );
  return row?.id ?? null;
}

/**
 * Add (or, if already known, rename) an address entered by hand.
 */
export async function upsertKnownAddress(
  context: ContextServer,
  email: string,
  displayName: string,
): Promise<KnownAddress> {
  await execute(
    context,
    `INSERT INTO known_addresses (email, display_name, last_sent, created_at) VALUES (?, ?, 0, ?)
     ON CONFLICT(email) DO UPDATE SET display_name = excluded.display_name`,
    [email, displayName, nowSecs()],
  );
  return knownByEmail(context, email);
}

export async function updateKnownAddress(
  context: ContextServer,
  id: number,
  email: string,
  displayName: string,
): Promise<KnownAddress> {
  const updated = await getRow<{ id: number }>(
    context,
    'UPDATE known_addresses SET email = ?, display_name = ? WHERE id = ? RETURNING id',
    [email, displayName, id],
  );
  if (!updated) throw new Error(`no known address with id ${id}`);
  return knownByEmail(context, email);
}

export async function deleteKnownAddress(context: ContextServer, id: number): Promise<void> {
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM known_addresses WHERE id = ? RETURNING id',
    [id],
  );
  if (!deleted) throw new Error(`no known address with id ${id}`);
}

/**
 * Record a send to `rawEmail`: upsert it, bump last_sent, fill an empty display
 * name.
 */
export async function touchKnownAddress(
  context: ContextServer,
  rawEmail: string,
  displayName: string,
  now: number,
): Promise<void> {
  const email = normalizeSender(rawEmail);
  if (!email) return;
  await execute(
    context,
    `INSERT INTO known_addresses (email, display_name, last_sent, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET last_sent = excluded.last_sent,
       display_name = CASE WHEN known_addresses.display_name = '' THEN excluded.display_name
                           ELSE known_addresses.display_name END`,
    [email, displayName.trim(), now, now],
  );
}

/**
 * Forget a known address by its email (what marking the sender Spam does). True
 * if one was deleted.
 */
export async function forgetKnownAddress(
  context: ContextServer,
  rawEmail: string,
): Promise<boolean> {
  const email = normalizeSender(rawEmail);
  if (!email) return false;
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM known_addresses WHERE email = ? RETURNING id',
    [email],
  );
  return deleted !== null;
}

// --- blocked senders ---------------------------------------------------------

interface BlockedRow {
  id: number;
  email: string;
  display_name: string;
}

const mapBlocked = (r: BlockedRow): BlockedSender => ({
  id: r.id,
  email: r.email,
  displayName: r.display_name,
});

export async function listBlockedSenders(context: ContextServer): Promise<BlockedSender[]> {
  const rows = await getRows<BlockedRow>(
    context,
    'SELECT id, email, display_name FROM blocked_senders ORDER BY lower_unicode(email)',
  );
  return rows.map(mapBlocked);
}

async function blockedByEmail(context: ContextServer, email: string): Promise<BlockedSender> {
  const row = await getRow<BlockedRow>(
    context,
    'SELECT id, email, display_name FROM blocked_senders WHERE email = ?',
    [email],
  );
  return mapBlocked(row!);
}

/**
 * The id of the blocked sender stored under `email`, or null.
 */
export async function blockedSenderIdByEmail(
  context: ContextServer,
  email: string,
): Promise<number | null> {
  const row = await getRow<{ id: number }>(
    context,
    'SELECT id FROM blocked_senders WHERE email = ?',
    [email],
  );
  return row?.id ?? null;
}

export async function upsertBlockedSender(
  context: ContextServer,
  email: string,
  displayName: string,
): Promise<BlockedSender> {
  await execute(
    context,
    `INSERT INTO blocked_senders (email, display_name, created_at) VALUES (?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET display_name = excluded.display_name`,
    [email, displayName, nowSecs()],
  );
  return blockedByEmail(context, email);
}

export async function updateBlockedSender(
  context: ContextServer,
  id: number,
  email: string,
  displayName: string,
): Promise<BlockedSender> {
  const updated = await getRow<{ id: number }>(
    context,
    'UPDATE blocked_senders SET email = ?, display_name = ? WHERE id = ? RETURNING id',
    [email, displayName, id],
  );
  if (!updated) throw new Error(`no blocked sender with id ${id}`);
  return blockedByEmail(context, email);
}

export async function deleteBlockedSender(context: ContextServer, id: number): Promise<void> {
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM blocked_senders WHERE id = ? RETURNING id',
    [id],
  );
  if (!deleted) throw new Error(`no blocked sender with id ${id}`);
}

export async function forgetBlockedSender(
  context: ContextServer,
  rawEmail: string,
): Promise<boolean> {
  const email = normalizeSender(rawEmail);
  if (!email) return false;
  const deleted = await getRow<{ id: number }>(
    context,
    'DELETE FROM blocked_senders WHERE email = ? RETURNING id',
    [email],
  );
  return deleted !== null;
}

// --- remote-image permissions ------------------------------------------------

/**
 * Whether this sender's messages may load remote images: the address, or one of
 * its domains.
 */
export async function senderRemoteImages(context: ContextServer, email: string): Promise<boolean> {
  for (const key of senderKeys(email)) {
    const r = await getRow<{ remote_images: number }>(
      context,
      'SELECT remote_images FROM sender_permissions WHERE email = ?',
      [key],
    );
    if (r && r.remote_images) return true;
  }
  return false;
}

export async function setSenderRemoteImages(
  context: ContextServer,
  key: string,
  allow: boolean,
): Promise<void> {
  await execute(
    context,
    `INSERT INTO sender_permissions (email, remote_images, created_at) VALUES (?, ?, ?)
     ON CONFLICT(email) DO UPDATE SET remote_images = excluded.remote_images`,
    [key, allow ? 1 : 0, nowSecs()],
  );
}
