// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// addressBookService.ts - validation + logging around the local sender lists,
// the Thunderbird-CSV contacts import, and the remote-image permission (the
// reading pane's yellow bar).
//==============================================================================

import fs from 'node:fs';
import type { ContextServer } from '../context';
import { runInTransaction } from '../dbUtils';
import { logInfo } from '../log';
import { normalizeSender } from '../mail/senders';
import * as repo from './addressBookRepository';

const str = (v: unknown) => String(v ?? '').trim();

// --- contacts ----------------------------------------------------------------

function cleanContact(context: ContextServer, raw: any) {
  const c = { displayName: str(raw?.displayName), email: str(raw?.email), notes: str(raw?.notes) };
  if (!c.email)
    throw new Error(
      context.t(
        'The contact email is empty.',
        "L'adresse du contact est vide.",
        'Die E-Mail-Adresse des Kontakts ist leer.',
        'La dirección de correo del contacto está vacía.',
        '連絡先のメールアドレスが入力されていません。',
      ),
    );
  return c;
}

export async function contactCreate(context: ContextServer, raw: any) {
  const c = await runInTransaction(context, (ctx) =>
    repo.insertContact(ctx, cleanContact(ctx, raw)),
  );
  logInfo('contacts', `created #${c.id}`);
  return c;
}

export async function contactUpdate(context: ContextServer, id: number, raw: any) {
  const c = await runInTransaction(context, (ctx) =>
    repo.updateContact(ctx, id, cleanContact(ctx, raw)),
  );
  logInfo('contacts', `updated #${id}`);
  return c;
}

export async function contactDelete(context: ContextServer, id: number) {
  await runInTransaction(context, (ctx) => repo.deleteContact(ctx, id));
  logInfo('contacts', `deleted #${id}`);
}

/**
 * Parse CSV text into records, RFC-4180 style: double-quoted fields, `""` = a
 * literal quote, commas / CR / LF allowed inside quotes; a leading BOM is
 * stripped; CR, LF and CRLF end a record.
 */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') {
      record.push(field);
      field = '';
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || record.length) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/**
 * Display Name + Primary Email (+ Nickname and Notes joined into the notes) of
 * each row of a Thunderbird "Export -> CSV" address book. Columns are found BY
 * NAME, case-insensitive.
 */
export function parseThunderbirdContactsCsv(context: ContextServer, text: string) {
  const [header, ...rows] = parseCsv(text);
  if (!header)
    throw new Error(
      context.t(
        'The CSV file is empty.',
        'Le fichier CSV est vide.',
        'Die CSV-Datei ist leer.',
        'El archivo CSV está vacío.',
        'CSVファイルが空です。',
      ),
    );
  const col = (name: string) =>
    header.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
  const nameIdx = col('Display Name');
  const nickIdx = col('Nickname');
  const notesIdx = col('Notes');
  const emailIdx = col('Primary Email');
  if (emailIdx < 0) {
    throw new Error(
      context.t(
        'There is no "Primary Email" column in the CSV.',
        "Le CSV n'a pas de colonne « Primary Email ».",
        'Die CSV-Datei hat keine Spalte „Primary Email“.',
        'El CSV no tiene ninguna columna “Primary Email”.',
        'CSVに「Primary Email」列がありません。',
      ),
    );
  }
  const field = (row: string[], i: number) => (i >= 0 ? (row[i] ?? '').trim() : '');
  const out: { displayName: string; email: string; notes: string }[] = [];
  for (const row of rows) {
    const email = field(row, emailIdx);
    if (!email) continue;
    out.push({
      displayName: field(row, nameIdx),
      email,
      notes: `${field(row, nickIdx)} ${field(row, notesIdx)}`.trim(),
    });
  }
  return out;
}

/**
 * Import a Thunderbird contacts CSV the user picked (its path, from the main
 * process's dialog).
 */
export async function contactsImportTbCsv(context: ContextServer, filePath: string) {
  let text: string;
  try {
    text = fs.readFileSync(filePath).toString('utf8');
  } catch (e: any) {
    throw new Error(
      context.t(
        `Could not read the CSV file: ${e?.message}`,
        `Impossible de lire le fichier CSV : ${e?.message}`,
        `Die CSV-Datei konnte nicht gelesen werden: ${e?.message}`,
        `No se pudo leer el archivo CSV: ${e?.message}`,
        `CSVファイルを読み取れませんでした：${e?.message}`,
      ),
      { cause: e },
    );
  }
  const entries = parseThunderbirdContactsCsv(context, text);
  const [imported, skipped] = await runInTransaction(context, (ctx) =>
    repo.importContacts(ctx, entries),
  );
  logInfo('contacts', `imported ${imported}, skipped ${skipped} from a CSV file`);
  return { imported, skipped, contacts: await repo.listContacts(context) };
}

// --- known addresses / blocked senders ---------------------------------------

function cleanKey(context: ContextServer, raw: any): [string, string] {
  const email = normalizeSender(str(raw?.email));
  if (!email)
    throw new Error(
      context.t(
        'The address is empty.',
        "L'adresse est vide.",
        'Die Adresse ist leer.',
        'La dirección está vacía.',
        'アドレスが入力されていません。',
      ),
    );
  return [email, str(raw?.displayName)];
}

/**
 * An edit renaming an entry onto another one's address (the lists are keyed by
 * address).
 */
function alreadyListed(context: ContextServer, email: string) {
  return context.t(
    `${email} is already in the list.`,
    `${email} est déjà dans la liste.`,
    `${email} ist bereits in der Liste.`,
    `${email} ya está en la lista.`,
    `${email}はすでにリストにあります。`,
  );
}

export async function knownAddressCreate(context: ContextServer, raw: any) {
  const [email, name] = cleanKey(context, raw);
  const k = await runInTransaction(context, (ctx) => repo.upsertKnownAddress(ctx, email, name));
  logInfo('known', `added known address #${k.id}`);
  return k;
}

/**
 * The "already listed" check and the update share one transaction, so no other
 * write slips between them.
 */
export async function knownAddressUpdate(context: ContextServer, id: number, raw: any) {
  const [email, name] = cleanKey(context, raw);
  return runInTransaction(context, async (ctx) => {
    const other = await repo.knownAddressIdByEmail(ctx, email);
    if (other !== null && other !== id) throw new Error(alreadyListed(ctx, email));
    return repo.updateKnownAddress(ctx, id, email, name);
  });
}

export async function knownAddressDelete(context: ContextServer, id: number) {
  await repo.deleteKnownAddress(context, id);
  logInfo('known', `removed known address #${id}`);
}

export async function blockedSenderCreate(context: ContextServer, raw: any) {
  const [email, name] = cleanKey(context, raw);
  const b = await runInTransaction(context, (ctx) => repo.upsertBlockedSender(ctx, email, name));
  logInfo('blocked', `blocked #${b.id} (${b.email})`);
  return b;
}

export async function blockedSenderUpdate(context: ContextServer, id: number, raw: any) {
  const [email, name] = cleanKey(context, raw);
  return runInTransaction(context, async (ctx) => {
    const other = await repo.blockedSenderIdByEmail(ctx, email);
    if (other !== null && other !== id) throw new Error(alreadyListed(ctx, email));
    return repo.updateBlockedSender(ctx, id, email, name);
  });
}

export async function blockedSenderDelete(context: ContextServer, id: number) {
  await repo.deleteBlockedSender(context, id);
  logInfo('blocked', `unblocked #${id}`);
}

// --- remote images -----------------------------------------------------------

/**
 * Remember this sender's remote-image decision. `key` = an exact address or a
 * domain.
 */
export async function senderSetRemoteImages(
  context: ContextServer,
  rawKey: string,
  allow: boolean,
) {
  const key = normalizeSender(rawKey);
  if (!key)
    throw new Error(
      context.t(
        'The sender address is empty.',
        "L'adresse de l'expéditeur est vide.",
        'Die Absenderadresse ist leer.',
        'La dirección del remitente está vacía.',
        '差出人のアドレスが入力されていません。',
      ),
    );
  await repo.setSenderRemoteImages(context, key, allow);
  logInfo('messages', `remote content ${allow ? 'allowed' : 'blocked'} for sender ${key}`);
}
