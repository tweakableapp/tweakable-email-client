// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the store's folder pass (mailRepository storeFolderPass) and
// folder upsert, against a THROWAWAY SQLite database (TWEAKABLE_APP_DIR points
// at a temp folder) seeded with one account, its INBOX and a Sent folder.
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import { execute, getRow, getRows } from '../dbUtils';
import type { NewMessage } from './mimeParse';
import { listFolders, storeFolderPass, upsertFolder } from './mailRepository';

const SENT = 'Éléments envoyés';

let tmpDir: string;
const context = ContextServer.createBasic('en');

function msg(uid: number, unread = true): NewMessage {
  return {
    uid,
    messageId: `m${uid}@example.com`,
    sender: 'x@example.com',
    recipient: 'ann@example.com',
    recipients: ['ann@example.com'],
    cc: [],
    replyTo: '',
    subject: `S${uid}`,
    internalDate: 1000 + uid,
    sentDate: 1000 + uid,
    unread,
    flagged: false,
    sizeBytes: 1,
    hasAttachments: false,
    authenticated: false,
  };
}

const uidsOf = async (folderId: number) =>
  (
    await getRows<{ uid: number }>(
      context,
      'SELECT uid FROM messages WHERE folder_id = ? ORDER BY uid',
      [folderId],
    )
  ).map((r) => r.uid);

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'email-store-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
  await execute(
    context,
    `INSERT INTO accounts (id, name, server, username, enc_password, created_at)
       VALUES (1, 'ann@example.com', 'imap.example.com', 'ann@example.com', 'c2VhbGVk', 100)`,
  );
  await execute(
    context,
    `INSERT INTO folders (id, account_id, name, role, uid_validity, special_use)
       VALUES (1, 1, 'INBOX', 'inbox', 7, 1), (2, 1, ?, 'sent', 9, 0)`,
    [SENT],
  );
  await execute(
    context,
    `INSERT INTO messages (id, account_id, folder_id, uid, subject, unread, created_at)
       VALUES (1, 1, 1, 10, 'Hello', 1, 100), (2, 1, 1, 11, 'World', 0, 100),
              (3, 1, 2, 5, 'Sent one', 0, 100)`,
  );
});

afterAll(() => {
  closeDb(); // Windows cannot delete the folder while data.db is still open
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('upsertFolder', () => {
  it('keeps a known folder (id + messages) and refreshes its role; a new one gets a row', async () => {
    expect(await upsertFolder(context, 1, SENT, 'sent', true)).toBe(2);
    expect(await getRow(context, 'SELECT name, special_use FROM folders WHERE id = 2')).toEqual({
      name: SENT,
      special_use: 1,
    });
    expect(await uidsOf(2)).toEqual([5]);
    const archive = await upsertFolder(context, 1, 'Archives', 'archive', false);
    expect(archive).not.toBe(2);
    expect(await upsertFolder(context, 1, 'Archives', 'archive', false)).toBe(archive);
  });
});

describe('storeFolderPass', () => {
  it('adds, reflags and drops the expunged uids, even below the window', async () => {
    const r = await storeFolderPass(context, 1, 1, {
      uidValidity: 7,
      uidNext: 13,
      uidValidityChanged: false,
      // uid 10 was expunged elsewhere; 11 became unread; 12 is new.
      window: [
        [11, true, false],
        [12, true, false],
      ],
      newMessages: [msg(12)],
    });
    expect(r).toEqual({ added: 1, updated: 1, removed: 1 });
    expect(await uidsOf(1)).toEqual([11, 12]);
    expect(
      (
        await getRow<{ unread: number }>(
          context,
          'SELECT unread FROM messages WHERE folder_id = 1 AND uid = 11',
        )
      )?.unread,
    ).toBe(1);
  });

  it('empties the folder when the server holds nothing any more', async () => {
    const r = await storeFolderPass(context, 1, 1, {
      uidValidity: 7,
      uidNext: 13,
      uidValidityChanged: false,
      window: [],
      newMessages: [],
    });
    expect(r.removed).toBe(2);
    expect(await uidsOf(1)).toEqual([]);
  });

  it('starts over on a UIDVALIDITY change', async () => {
    await storeFolderPass(context, 1, 2, {
      uidValidity: 10,
      uidNext: 3,
      uidValidityChanged: true,
      window: [
        [1, false, false],
        [2, false, false],
      ],
      newMessages: [msg(1, false), msg(2, false)],
    });
    expect(await uidsOf(2)).toEqual([1, 2]);
    expect(
      (
        await getRow<{ uid_validity: number }>(
          context,
          'SELECT uid_validity FROM folders WHERE id = 2',
        )
      )?.uid_validity,
    ).toBe(10);
  });
  // A real server hands out MODSEQs past 2^53: node:sqlite refuses to read one
  // into a JS number, and a number would round it (neighbouring marks would
  // compare equal).
  it('keeps a 64-bit CONDSTORE mark exact', async () => {
    const big = '1000000000000013433';
    await storeFolderPass(
      context,
      1,
      2,
      { uidValidity: 10, uidNext: 3, uidValidityChanged: false, window: [], newMessages: [] },
      big,
    );
    expect((await listFolders(context, 1)).find((f) => f.id === 2)?.highestModSeq).toBe(big);
  });
});
