// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the sync's Stop button (syncStop, syncService.ts): a run
// stuck on a server that never answers ends as soon as Stop is pressed, with
// no failure reported for the stopped account and nothing stored; a folder cut
// part-way keeps the headers already fetched and the next sync resumes; the
// mail a spam / Sent rule had still to act on is held back. Uses a THROWAWAY
// SQLite database (TWEAKABLE_APP_DIR points at a temp folder) and a local TCP
// server that accepts connections and stays silent.
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import { closeDb } from '../db';
import { execute, getRow, getRows } from '../dbUtils';
import { accountCreate } from '../accounts/accountsService';
import { lockVaultForTests, setupVault } from '../vault/vault';
import type { ImapFlow } from 'imapflow';
import type { NewMessage } from './mimeParse';
import { syncFolder, type FolderSync } from './imapOps';
import { storeFolderPass, upsertFolder } from './mailRepository';
import { holdBackRuleTargets, syncRun, syncStop, type FolderPass } from './syncService';

let tmpDir: string;
let server: Server;
let port = 0;
const sockets: Socket[] = [];
/**
 * Resolves each time the silent server accepts a connection.
 */
let connected: () => void = () => {};
const context = ContextServer.createBasic('en');

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'email-sync-stop-unit-'));
  process.env.TWEAKABLE_APP_DIR = tmpDir;
  server = createServer((socket) => {
    sockets.push(socket);
    connected();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  await setupVault(context, 'master password for the test');
  for (const name of ['first@example.com', 'second@example.com']) {
    await accountCreate(context, {
      name,
      server: '127.0.0.1',
      port,
      username: name,
      password: 'secret',
    });
  }
});

afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  lockVaultForTests();
  closeDb();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('syncStop', () => {
  it('says there was nothing to stop when no sync runs', () => {
    expect(syncStop()).toBe(false);
  });

  it('ends a run stuck on a silent server at once, skipping the other accounts', async () => {
    const reached = new Promise<void>((resolve) => (connected = resolve));
    const run = syncRun(context, null, false);
    await reached;
    const before = sockets.length;
    const t0 = Date.now();
    expect(syncStop()).toBe(true);
    const results = await run;
    // Well under the client's own connection timeout.
    expect(Date.now() - t0).toBeLessThan(2000);
    // The stopped account is not a failure, and the second one never started.
    expect(results).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(sockets.length).toBe(before);
    // Nothing stored.
    const folders = await getRow<{ n: number }>(context, 'SELECT COUNT(*) AS n FROM folders', []);
    expect(folders?.n).toBe(0);
    // The run is over: a second Stop finds nothing.
    expect(syncStop()).toBe(false);
  });
});

/**
 * A fake ImapFlow holding uids 1..`count` (all unread): the whole-folder FETCH
 * answers, then each header chunk answers until `failAtChunk`, where it aborts
 * `stop` and throws like a closed connection.
 */
function fakeClient(count: number, failAtChunk: number, stop: AbortController) {
  let chunk = 0;
  const all = Array.from({ length: count }, (_, i) => i + 1);
  return {
    mailboxOpen: async () => ({ uidValidity: 7, uidNext: count + 1, exists: count }),
    fetchAll: async (range: string) => {
      if (range === '1:*') return all.map((uid) => ({ uid, flags: new Set<string>() }));
      if (++chunk === failAtChunk) {
        stop.abort(new Error('Sync stopped'));
        throw new Error('Connection not available');
      }
      return range.split(',').map((u) => ({
        uid: Number(u),
        flags: new Set<string>(),
        size: 10,
        internalDate: new Date(2026, 0, 1),
        headers: Buffer.from(`Message-ID: <m${u}@example.com>\r\nSubject: S${u}\r\n\r\n`),
      }));
    },
  } as unknown as ImapFlow;
}

describe('a folder cut part-way', () => {
  it('keeps the headers fetched before the stop, and the next sync fetches the rest', async () => {
    const accountId = (await getRow<{ id: number }>(
      context,
      'SELECT id FROM accounts ORDER BY id LIMIT 1',
      [],
    ))!.id;
    const folderId = await upsertFolder(context, accountId, 'INBOX', 'inbox', false);

    // 120 messages = chunks of 50, 50, 20: the stop lands on the second chunk.
    const stop = new AbortController();
    const partial = await syncFolder(
      fakeClient(120, 2, stop),
      'INBOX',
      0,
      new Set(),
      context,
      stop.signal,
    );
    expect(partial.partial).toBe(true);
    expect(partial.window).toHaveLength(120);
    expect(partial.newMessages.map((m) => m.uid)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    const first = await storeFolderPass(context, accountId, folderId, partial, '0');
    expect(first).toEqual({ added: 50, updated: 0, removed: 0 });

    // The next sync asks only for what is missing.
    const stored = new Set(
      (
        await getRows<{ uid: number }>(context, 'SELECT uid FROM messages WHERE folder_id = ?', [
          folderId,
        ])
      ).map((r) => r.uid),
    );
    const rest = await syncFolder(
      fakeClient(120, 0, new AbortController()),
      'INBOX',
      7,
      stored,
      context,
    );
    expect(rest.partial).toBeUndefined();
    expect(rest.newMessages).toHaveLength(70);
    await storeFolderPass(context, accountId, folderId, rest, '5');
    const n = await getRow<{ n: number }>(
      context,
      'SELECT COUNT(*) AS n FROM messages WHERE folder_id = ?',
      [folderId],
    );
    expect(n?.n).toBe(120);
    await execute(context, 'DELETE FROM messages WHERE folder_id = ?', [folderId]);
  });

  it('rethrows a real error when no stop was asked', async () => {
    const stop = new AbortController();
    const client = fakeClient(120, 2, new AbortController());
    await expect(syncFolder(client, 'INBOX', 0, new Set(), context, stop.signal)).rejects.toThrow(
      'Connection not available',
    );
  });
});

function newMsg(uid: number, sender: string, extra: Partial<NewMessage> = {}): NewMessage {
  return {
    uid,
    messageId: `m${uid}@example.com`,
    sender,
    recipient: 'me@example.com',
    recipients: ['me@example.com'],
    cc: [],
    replyTo: '',
    subject: `S${uid}`,
    internalDate: 5000,
    sentDate: 5000,
    unread: true,
    flagged: false,
    sizeBytes: 1,
    hasAttachments: false,
    authenticated: false,
    ...extra,
  };
}

function pass(name: string, role: string, msgs: NewMessage[]): FolderPass {
  const sync: FolderSync = {
    uidValidity: 1,
    uidNext: 100,
    uidValidityChanged: false,
    window: msgs.map((m) => [m.uid, m.unread, false]),
    newMessages: msgs,
  };
  return { name, role, pass: sync, modSeq: '42' };
}

describe('holdBackRuleTargets', () => {
  const rules = {
    sentMessageIds: () => new Set(['m1@example.com']),
    trusted: new Set(['friend@example.com']),
    blocked: new Set(['pest@example.com']),
    inboxName: 'INBOX',
    spamName: 'Junk',
    cutoff: 1000,
  };

  it('holds back what a rule had still to act on, and nothing else', () => {
    const inbox = pass('INBOX', 'inbox', [
      newMsg(10, 'pest@example.com'),
      newMsg(11, 'someone@example.com'),
      // Too old for the rules: stored as is.
      newMsg(12, 'pest@example.com', { internalDate: 10 }),
    ]);
    const spam = pass('Junk', 'spam', [
      newMsg(20, 'friend@example.com', { authenticated: true }),
      // Not authenticated: never rescued, so stored.
      newMsg(21, 'friend@example.com'),
      newMsg(22, 'pest@example.com'),
      // Already read: the blocked rule has nothing left to do.
      newMsg(23, 'pest@example.com', { unread: false }),
    ]);
    const sent = pass('Sent', 'sent', [
      // Same Message-ID as a stored copy, then a duplicate within the pass.
      newMsg(1, 'me@example.com'),
      newMsg(30, 'me@example.com', { messageId: 'x@example.com' }),
      newMsg(31, 'me@example.com', { messageId: 'x@example.com' }),
    ]);
    const other = pass('Drafts', 'drafts', [newMsg(40, 'pest@example.com')]);

    holdBackRuleTargets([inbox, spam, sent, other], rules);

    expect(inbox.pass.newMessages.map((m) => m.uid)).toEqual([11, 12]);
    expect(inbox.pass.window.map(([uid]) => uid)).toEqual([11, 12]);
    expect(spam.pass.newMessages.map((m) => m.uid)).toEqual([21, 23]);
    expect(sent.pass.newMessages.map((m) => m.uid)).toEqual([30]);
    expect(other.pass.newMessages.map((m) => m.uid)).toEqual([40]);
    // A pass that lost messages is re-read in full next time.
    expect([inbox.modSeq, spam.modSeq, sent.modSeq, other.modSeq]).toEqual(['0', '0', '0', '42']);
  });

  it('marks a folder cut part-way for a full re-read', () => {
    const p = pass('Trash', 'trash', [newMsg(50, 'someone@example.com')]);
    p.pass.partial = true;
    holdBackRuleTargets([p], rules);
    expect(p.pass.newMessages).toHaveLength(1);
    expect(p.modSeq).toBe('0');
  });
});
