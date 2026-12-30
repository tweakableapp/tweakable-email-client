// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// syncService.ts - what the folder pane's "Update" button (and the 2-minute
// automatic poll) runs: one pass per account, one account at a time, each
// failure reported per account so one dead server never stops the others. No
// IDLE (the page polls), and only the folders the pane shows.
//
// Per account, on ONE session: the CONDSTORE + LIST-STATUS cheap poll (skip
// unchanged folders), LIST + role detection, a full pass over every tree-role
// folder, the Sent dedup, the spam rules (rescue trusted, DMARC-authenticated
// senders out of Spam / move blocked senders' mail to Spam - both only for mail
// of the last 14 days), and a body prefetch of the new Inbox mail. Only then is
// the store written, in one transaction.
//
// The Stop button (syncStop) ends a run at once: the account being polled has
// its connection closed, what it already fetched is stored (whole folders, and
// the headers of a folder cut part-way; holdBackRuleTargets keeps out the mail
// a spam / Sent rule had still to act on) and the remaining accounts are
// skipped. The next sync fetches the rest.
//==============================================================================

import type { ContextServer } from '../context';
import { runInTransaction } from '../dbUtils';
import { nowSecs } from '../time';
import { emit } from '../events';
import { errText, logInfo, logWarn } from '../log';
import { listAccounts, setServerSavesSent, type Account } from '../accounts/accountsRepository';
import {
  listBlockedSenders,
  listContacts,
  listKnownAddresses,
} from '../addressBook/addressBookRepository';
import { supportsCondstorePoll } from './imapClient';
import {
  expungeUids,
  folderStatuses,
  listFolders,
  moveMessage,
  storeSeen,
  syncFolder,
  fetchRaws,
  type FolderStatus,
  type FolderSync,
} from './imapOps';
import { matchesSenderSet, normalizeSender } from './senders';
import { parseBody, type NewMessage } from './mimeParse';
import {
  folderMessageIds,
  folderUids,
  listFolders as listStoredFolders,
  messageIdAt,
  storeFolderPass,
  storeMessageBody,
  upsertFolder,
} from './mailRepository';
import { withStoppableSession } from './session';

export interface SyncResult {
  accountId: number;
  accountName: string;
  ok: boolean;
  added: number;
  updated: number;
  removed: number;
  rescued: number;
  blocked: number;
  error: string;
}

/**
 * The roles the pane shows - the only folders the sync fetches (never All
 * Mail).
 */
export const SYNCED_ROLES = ['inbox', 'sent', 'drafts', 'backup', 'spam', 'trash'];

/**
 * The spam rules only touch messages that arrived within 14 days (a first sync
 * must not avalanche).
 */
const AUTO_MOVE_MAX_AGE_SECS = 14 * 24 * 60 * 60;

/**
 * New Inbox bodies up to this size are downloaded during the sync, so the first
 * click is instant.
 */
const PREFETCH_MAX_BODY_BYTES = 2 * 1024 * 1024;

interface KnownFolder {
  uidValidity: number;
  highestModSeq: string;
  uids: Set<number>;
  /**
   * Sent folders only: the Message-IDs already stored (the duplicate-copy
   * check).
   */
  messageIds: Set<string>;
}

const EMPTY_KNOWN: KnownFolder = {
  uidValidity: 0,
  highestModSeq: '0',
  uids: new Set(),
  messageIds: new Set(),
};

/**
 * The runs in flight, each with the switch its Stop button pulls.
 */
const activeRuns = new Set<AbortController>();

/**
 * Stop the sync run(s) in flight (the progress note's Stop button). Returns
 * whether there was one.
 */
export function syncStop(): boolean {
  for (const run of activeRuns) run.abort(new Error('Sync stopped'));
  return activeRuns.size > 0;
}

/**
 * One folder's fetched pass, waiting to be stored.
 */
export interface FolderPass {
  name: string;
  role: string;
  pass: FolderSync;
  /**
   * The CONDSTORE mark to store ('0' = the cheap poll must not skip the folder
   * next time).
   */
  modSeq: string;
}

/**
 * What the spam / Sent rules go by, for holdBackRuleTargets.
 */
export interface RuleInputs {
  /**
   * Per Sent folder name: the Message-IDs already stored.
   */
  sentMessageIds: (folderName: string) => Set<string>;
  trusted: Set<string>;
  blocked: Set<string>;
  inboxName: string | undefined;
  spamName: string | undefined;
  /**
   * The rules only touch mail that arrived after this (unix seconds).
   */
  cutoff: number;
}

/**
 * A stopped sync stores what it fetched, except the new mail a rule had still
 * to act on: a Sent duplicate not yet expunged, a trusted sender's Spam not yet
 * rescued, a blocked sender's mail not yet moved / marked read. Stored, it
 * would never be new again and the rule would miss it for good; held back, the
 * next sync fetches it again and applies the rule. A pass that loses messages
 * (or was cut part-way) gets modSeq '0', so the next cheap poll re-reads it.
 */
export function holdBackRuleTargets(passes: FolderPass[], r: RuleInputs): void {
  for (const p of passes) {
    const held = new Set<number>();
    if (p.role === 'sent') {
      const seen = new Set(r.sentMessageIds(p.name));
      for (const m of [...p.pass.newMessages].sort((a, b) => a.uid - b.uid)) {
        if (!m.messageId) continue;
        if (seen.has(m.messageId)) held.add(m.uid);
        else seen.add(m.messageId);
      }
    }
    const recent = (m: NewMessage) => m.internalDate >= r.cutoff;
    if (p.name === r.spamName && r.inboxName) {
      for (const m of p.pass.newMessages) {
        if (!recent(m)) continue;
        const isBlocked = matchesSenderSet(r.blocked, m.sender);
        const rescue = m.authenticated && !isBlocked && matchesSenderSet(r.trusted, m.sender);
        if (rescue || (isBlocked && m.unread)) held.add(m.uid);
      }
    }
    if (p.name === r.inboxName && r.spamName) {
      for (const m of p.pass.newMessages) {
        if (recent(m) && matchesSenderSet(r.blocked, m.sender)) held.add(m.uid);
      }
    }
    if (held.size) {
      p.pass.newMessages = p.pass.newMessages.filter((m) => !held.has(m.uid));
      p.pass.window = p.pass.window.filter(([uid]) => !held.has(uid));
    }
    if (held.size || p.pass.partial) p.modSeq = '0';
  }
}

/**
 * Fetch new mail. `accountId` limits the run to one account; null does them
 * all. `autoOnly` (the automatic poll, and the header button) keeps only the
 * accounts opted into automatic sync.
 */
export async function syncRun(
  context: ContextServer,
  accountId: number | null,
  autoOnly: boolean,
): Promise<SyncResult[]> {
  const accounts = (await listAccounts(context))
    .filter((a) => accountId === null || a.id === accountId)
    .filter((a) => !autoOnly || a.autoSync);
  if (!accounts.length) {
    if (autoOnly) {
      emit('sync://done', []);
      return [];
    }
    throw new Error(
      context.t(
        'There is no account to update.',
        "Il n'y a aucun compte à mettre à jour.",
        'Es gibt kein Konto zum Aktualisieren.',
        'No hay ninguna cuenta que actualizar.',
        '更新するアカウントがありません。',
      ),
    );
  }
  const results: SyncResult[] = [];
  const run = new AbortController();
  activeRuns.add(run);
  try {
    await syncAccounts(context, accounts, run.signal, results);
  } finally {
    activeRuns.delete(run);
  }
  emit('sync://done', results);
  return results;
}

/**
 * The run's loop: one account after the other, until done or stopped. The
 * account a Stop lands on stores what it fetched and reports it; stopped
 * before it fetched anything, it gets no result (it is not a failure).
 */
async function syncAccounts(
  context: ContextServer,
  accounts: Account[],
  signal: AbortSignal,
  results: SyncResult[],
): Promise<void> {
  for (const account of accounts) {
    if (signal.aborted) break;
    emit('sync://progress', { accountId: account.id, accountName: account.name });
    let result: SyncResult;
    try {
      const r = await syncAccount(context, account, signal);
      logInfo(
        'sync',
        `${account.name}: ${r.added} new, ${r.updated} updated, ${r.removed} removed, ${r.rescued} rescued, ${r.blocked} blocked`,
      );
      result = { accountId: account.id, accountName: account.name, ok: true, ...r, error: '' };
    } catch (e) {
      if (signal.aborted) {
        logInfo('sync', `${account.name}: stopped by the user before anything was fetched`);
        break;
      }
      logWarn('sync', `${account.name}: ${errText(e)}`);
      result = {
        accountId: account.id,
        accountName: account.name,
        ok: false,
        added: 0,
        updated: 0,
        removed: 0,
        rescued: 0,
        blocked: 0,
        error: errText(e),
      };
    }
    // Pushed per account, so the page can list this account's new mail right
    // away.
    emit('sync://account-done', result);
    results.push(result);
  }
}

async function syncAccount(context: ContextServer, account: Account, signal: AbortSignal) {
  // Everything we already hold, keyed by server folder name - read before
  // connecting.
  const known = new Map<string, KnownFolder>();
  for (const f of await listStoredFolders(context, account.id)) {
    known.set(f.name, {
      uidValidity: f.uidValidity,
      highestModSeq: f.highestModSeq,
      uids: new Set(await folderUids(context, f.id)),
      messageIds: f.role === 'sent' ? new Set(await folderMessageIds(context, f.id)) : new Set(),
    });
  }
  // Trust = Contacts + known addresses; the block list drives the inverse rule.
  const trusted = new Set<string>();
  for (const c of await listContacts(context)) {
    const e = normalizeSender(c.email);
    if (e) trusted.add(e);
  }
  for (const k of await listKnownAddresses(context)) {
    const e = normalizeSender(k.email);
    if (e) trusted.add(e);
  }
  const blocked = new Set(
    (await listBlockedSenders(context)).map((b) => normalizeSender(b.email)).filter(Boolean),
  );
  const name = account.name;

  const net = await withStoppableSession(context, account, signal, async (client) => {
    const usePoll = supportsCondstorePoll(client);
    let statuses = new Map<string, FolderStatus>();
    if (usePoll) {
      try {
        statuses = await folderStatuses(client);
      } catch (e) {
        // A LIST-STATUS hiccup must not fail the account: every folder just
        // takes the full pass.
        logWarn('sync', `${name}: LIST-STATUS pre-pass failed (${errText(e)}); full sync`);
      }
    }
    const folders = await listFolders(client);
    const knownOf = (f: { name: string }) => known.get(f.name) ?? EMPTY_KNOWN;
    const passes: FolderPass[] = [];
    let skipped = 0;
    for (const folder of folders) {
      if (signal.aborted) break;
      if (!SYNCED_ROLES.includes(folder.role)) continue;
      const k = knownOf(folder);
      const status = statuses.get(folder.name);
      // Skip a folder the poll proves unchanged: same UIDVALIDITY, same
      // CONDSTORE mark and same message count (the count catches an expunge
      // that leaves HIGHESTMODSEQ untouched).
      if (
        status &&
        k.highestModSeq !== '0' &&
        status.highestModSeq !== '0' &&
        status.highestModSeq === k.highestModSeq &&
        status.uidValidity === k.uidValidity &&
        status.messages === k.uids.size
      ) {
        skipped++;
        continue;
      }
      let pass: FolderSync;
      try {
        pass = await syncFolder(client, folder.name, k.uidValidity, k.uids, context, signal);
      } catch (e) {
        // Stopped: keep the folders already fetched, drop this one.
        if (signal.aborted) break;
        throw e;
      }
      passes.push({
        name: folder.name,
        role: folder.role,
        pass,
        modSeq: status?.highestModSeq ?? '0',
      });
    }

    // Sent dedup: Gmail, Zoho and others file an SMTP submission into Sent
    // themselves, sometimes after our own copy was mirrored - a duplicate (same
    // Message-ID, another uid).
    // Every sync collapses those, keyed on the folder's own Message-IDs.
    // Finding one also proves this server keeps its own copy (recorded below,
    // so sends stop uploading one).
    let sentDupsFound = false;
    for (const p of signal.aborted ? [] : passes) {
      if (p.role !== 'sent' || !p.pass.newMessages.length) continue;
      const seen = new Set(knownOf(p).messageIds);
      const dups: { uid: number; mid: string; subject: string }[] = [];
      for (const m of [...p.pass.newMessages].sort((a, b) => a.uid - b.uid)) {
        if (!m.messageId) continue;
        if (seen.has(m.messageId)) dups.push({ uid: m.uid, mid: m.messageId, subject: m.subject });
        else seen.add(m.messageId);
      }
      if (!dups.length) continue;
      const uids = dups.map((d) => d.uid);
      try {
        await expungeUids(client, p.name, uids);
        for (const d of dups) {
          logInfo(
            'sync',
            `${name}/${p.name}: expunged duplicate sent copy uid ${d.uid} (Message-ID ${d.mid} already held) "${d.subject}"`,
          );
        }
        p.pass.newMessages = p.pass.newMessages.filter((m) => !uids.includes(m.uid));
        p.pass.window = p.pass.window.filter(([uid]) => !uids.includes(uid));
        sentDupsFound = true;
      } catch (e) {
        logWarn(
          'sync',
          `${name}/${p.name}: could not expunge ${dups.length} duplicate sent copy(ies): ${errText(e)}`,
        );
      }
    }

    const spamName = folders.find((f) => f.role === 'spam')?.name;
    const inboxName = folders.find((f) => f.role === 'inbox')?.name;
    const cutoff = nowSecs() - AUTO_MOVE_MAX_AGE_SECS;

    // Rescue: trusted, AUTHENTICATED senders' new Spam arrivals -> Inbox (a
    // block wins over trust).
    let rescued = 0;
    if (trusted.size && spamName && inboxName && !signal.aborted) {
      const spamPass = passes.find((p) => p.name === spamName);
      if (spamPass) {
        const candidates = spamPass.pass.newMessages.filter(
          (r) =>
            r.authenticated &&
            r.internalDate >= cutoff &&
            matchesSenderSet(trusted, r.sender) &&
            !matchesSenderSet(blocked, r.sender),
        );
        const moved = new Set<number>();
        for (const c of candidates) {
          try {
            await moveMessage(client, spamName, c.uid, inboxName, context);
            moved.add(c.uid);
            logInfo('spam', `${name}: rescued from Spam (trusted sender): ${c.subject}`);
          } catch (e) {
            logWarn('spam', `${name}: could not rescue a Spam message: ${errText(e)}`);
          }
        }
        rescued = moved.size;
        if (moved.size) {
          spamPass.pass.newMessages = spamPass.pass.newMessages.filter((r) => !moved.has(r.uid));
          // Re-sync the Inbox now, so the rescued mail (new uids there) lands
          // locally at once.
          const inboxRow = folders.find((f) => f.name === inboxName)!;
          const k = knownOf(inboxRow);
          try {
            const inboxPass = await syncFolder(
              client,
              inboxName,
              k.uidValidity,
              k.uids,
              context,
              signal,
            );
            const i = passes.findIndex((p) => p.name === inboxName);
            if (i >= 0) passes[i].pass = inboxPass;
            else
              passes.push({
                name: inboxName,
                role: 'inbox',
                pass: inboxPass,
                modSeq: statuses.get(inboxName)?.highestModSeq ?? '0',
              });
          } catch (e) {
            logWarn('spam', `${name}: Inbox re-sync after rescue failed: ${errText(e)}`);
          }
        }
      }
    }

    // Block: blocked senders' new Inbox arrivals -> Spam, marked read. No auth
    // gate (spam usually fails DMARC). They are just not stored under the
    // Inbox; they appear in Spam next poll.
    let blockedCount = 0;
    if (blocked.size && inboxName && spamName && !signal.aborted) {
      const inboxPass = passes.find((p) => p.name === inboxName);
      if (inboxPass) {
        const targets = inboxPass.pass.newMessages.filter(
          (r) => r.internalDate >= cutoff && matchesSenderSet(blocked, r.sender),
        );
        const moved = new Set<number>();
        for (const t of targets) {
          try {
            await storeSeen(client, inboxName, t.uid, true, context);
          } catch (e) {
            logWarn('spam', `${name}: could not mark a blocked message read: ${errText(e)}`);
          }
          try {
            await moveMessage(client, inboxName, t.uid, spamName, context);
            moved.add(t.uid);
            logInfo('spam', `${name}: blocked sender -> Spam: ${t.subject}`);
          } catch (e) {
            logWarn('spam', `${name}: could not move a blocked message to Spam: ${errText(e)}`);
          }
        }
        blockedCount = moved.size;
        if (moved.size) {
          inboxPass.pass.newMessages = inboxPass.pass.newMessages.filter((r) => !moved.has(r.uid));
        }
      }
      // A blocked sender's mail can also reach Spam directly (the server's
      // filter): mark it read too.
      const spamPass = passes.find((p) => p.name === spamName);
      if (spamPass) {
        for (const row of spamPass.pass.newMessages) {
          if (!row.unread || row.internalDate < cutoff || !matchesSenderSet(blocked, row.sender))
            continue;
          try {
            await storeSeen(client, spamName, row.uid, true, context);
            row.unread = false;
          } catch (e) {
            logWarn('spam', `${name}: could not mark a blocked Spam message read: ${errText(e)}`);
          }
        }
      }
    }

    // Body prefetch: the new (non-spam, already filtered) Inbox arrivals, under
    // a size cap.
    let prefetched: [number, Buffer][] = [];
    if (inboxName && !signal.aborted) {
      const inboxPass = passes.find((p) => p.name === inboxName);
      const uids =
        inboxPass?.pass.newMessages
          .filter((m) => m.sizeBytes <= PREFETCH_MAX_BODY_BYTES)
          .map((m) => m.uid) ?? [];
      if (uids.length) {
        try {
          prefetched = await fetchRaws(client, inboxName, uids);
        } catch (e) {
          logWarn('sync', `${name}: Inbox body prefetch failed: ${errText(e)}`);
        }
      }
    }
    if (usePoll) logInfo('sync', `${name}: cheap poll skipped ${skipped} unchanged folder(s)`);
    if (signal.aborted) {
      holdBackRuleTargets(passes, {
        sentMessageIds: (folderName) => known.get(folderName)?.messageIds ?? new Set(),
        trusted,
        blocked,
        inboxName,
        spamName,
        cutoff,
      });
      logInfo(
        'sync',
        `${name}: stopped by the user - storing the ${passes.length} folder(s) fetched`,
      );
    }
    return { folders, passes, rescued, blockedCount, prefetched, sentDupsFound };
  });

  // Parse the prefetched bodies BEFORE the write block (parsing is async).
  const parsedBodies = await Promise.all(
    net.prefetched.map(async ([uid, raw]) => ({ uid, raw, parsed: await parseBody(raw) })),
  );

  return runInTransaction(context, async (ctx) => {
    // Store every listed folder (incl. the no-role ones) so the role detection
    // stays complete.
    const folderIds = new Map<string, number>();
    for (const f of net.folders) {
      folderIds.set(f.name, await upsertFolder(ctx, account.id, f.name, f.role, f.specialUse));
    }
    if (net.sentDupsFound && !account.serverSavesSent) {
      await setServerSavesSent(ctx, account.id, true);
      logInfo(
        'sync',
        `${account.name}: learned that the server keeps its own copy of sent mail - sends will not upload one`,
      );
    }
    let added = 0;
    let updated = 0;
    let removed = 0;
    for (const p of net.passes) {
      const folderId =
        folderIds.get(p.name) ?? (await upsertFolder(ctx, account.id, p.name, p.role, false));
      if (p.pass.uidValidityChanged) {
        logWarn(
          'sync',
          `${account.name}/${p.name}: UIDVALIDITY changed, dropped the cached messages`,
        );
      }
      const r = await storeFolderPass(ctx, account.id, folderId, p.pass, p.modSeq);
      added += r.added;
      updated += r.updated;
      removed += r.removed;
      if (p.role === 'inbox') {
        for (const b of parsedBodies) {
          const id = await messageIdAt(ctx, folderId, b.uid);
          if (id !== null) await storeMessageBody(ctx, id, b.raw, b.parsed);
        }
      }
    }
    return { added, updated, removed, rescued: net.rescued, blocked: net.blockedCount };
  });
}
