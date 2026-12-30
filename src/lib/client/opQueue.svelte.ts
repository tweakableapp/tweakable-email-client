// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// opQueue.svelte.ts - the main screen's optimistic action queue.
//
// Delete, the moves (Spam, Not spam, Block sender), the read / unread flag,
// "Mark all as read" and "Delete all" do NOT wait on the network. The list is
// updated at once and the server call is pushed onto this queue, drained one at
// a time in the background (the backend runs its mutations one at a time too,
// on its withMutationRail), so a slow IMAP round trip never blocks the
// interface. A few retries absorb a transient blip; a final failure is logged
// and left for the next sync to put right - the local view self-heals because
// these ops never touch the local DB until the server confirms (the backend
// writes the row only after the IMAP write).
//==============================================================================

import type { Context } from '$lib/common/context.svelte';
import { invoke } from './backend';
import type { Role } from '$lib/common/mailLabels';

/**
 * A single optimistic (role, account) unread-badge delta an op carries, so the
 * badge change survives a refreshUnread() DB read that races the in-flight op
 * (without it, a just-cleared pill flashes back on a folder switch). See
 * applyUnreadAdj / refreshUnread in +page.svelte.
 */
export type UnreadAdj = { role: string; accountId: number; delta: number };

/**
 * The read flag an op sets on list rows: on the messages `ids`, or (no ids) on
 * every message of `role` - of one account, or of all of them (`accountId`
 * null). Kept applied over every list reload until the op settles (see
 * unreadFlag): the backend writes the local row only once the server accepted
 * the change, so a reload that races the in-flight op (the sync's end-of-run
 * reload) would read the OLD flag and put the bold back on a message you just
 * opened.
 */
export type ReadFlag = {
  unread: boolean;
  ids?: number[];
  role?: string;
  accountId?: number | null;
};

export type PendingOp = {
  removes: number[];
  /**
   * The tree-badge change this op makes: applied eagerly on enqueue and then
   * kept applied on top of every DB read until the op settles (see enqueue /
   * pendingUnread). Absent for ops that touch no read state.
   */
  unread?: UnreadAdj[];
  /**
   * The read flag the op sets on list rows (see ReadFlag). Absent for ops that
   * touch no read state.
   */
  readFlag?: ReadFlag;
  /**
   * A whole folder this op empties ("Delete all"): every message of `role`, of
   * one account or of all of them (`accountId` null), stays hidden from the
   * list until the op settles (see folderHidden) - the folder may hold more
   * messages than the list loaded, so they cannot all go in `removes`.
   */
  hidesFolder?: { role: string; accountId: number | null };
  /**
   * The role the message lands in (a move). When that is the view on screen
   * once the op succeeds, the list reloads so the message shows up at once
   * instead of on the next sync (e.g. Inbox opened while a "Not spam" move was
   * in flight).
   */
  lands?: Role;
  label: string;
  run: () => Promise<unknown>;
};

const MAX_OP_ATTEMPTS = 4;
const backoff = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OpQueue {
  /**
   * A quiet, non-blocking one-liner under the folder tree when a queued action
   * finally failed (in the error colour). Deliberately NOT the blocking
   * ErrorModal: a modal popping up seconds after you moved on would be jarring,
   * and the next sync reconciles it anyway.
   */
  error = $state('');

  /**
   * Message ids optimistically hidden from the list while their delete / move
   * op is in flight, so a sync/poll that reloads the list mid-flight cannot
   * flicker the row back in (the message is still on the server until the op
   * lands). An id leaves the set when its op settles: kept gone on success,
   * freed on final failure so the next sync restores the true state. Not
   * reactive - only read when a reload rebuilds the list (see loadMessages).
   */
  /* eslint-disable-next-line svelte/prefer-svelte-reactivity --
     deliberately a plain Set: read only during a reload, never in a reactive
     context */
  readonly hidden = new Set<number>();

  #ops: PendingOp[] = [];
  #draining = false;
  #errorTimer: ReturnType<typeof setTimeout> | undefined;
  #context: Context;
  #applyUnread: (adjs: UnreadAdj[]) => void;
  #settled: (op: PendingOp, ok: boolean) => void;

  /**
   * `applyUnread` shows an op's badge deltas at once; `settled` runs after each
   * op settles (succeeded or finally failed), once its rows have left `hidden`.
   */
  constructor(
    context: Context,
    applyUnread: (adjs: UnreadAdj[]) => void,
    settled: (op: PendingOp, ok: boolean) => void,
  ) {
    this.#context = context;
    this.#applyUnread = applyUnread;
    this.#settled = settled;
  }

  enqueue(op: PendingOp) {
    // Reflect the op's optimistic unread-badge change at once. It is kept
    // applied on top of every later DB read (pendingUnread) until the op
    // settles, so a reload that races the in-flight op - a folder switch, a
    // sync - cannot flash the pre-op count back.
    if (op.unread?.length) this.#applyUnread(op.unread);
    this.#ops.push(op);
    void this.#drain();
  }

  /**
   * The badge deltas of every op not settled yet, to lay over a fresh DB read.
   */
  pendingUnread(): UnreadAdj[] {
    return this.#ops.flatMap((op) => op.unread ?? []);
  }

  /**
   * The unread flag a not-yet-settled op sets on this message (listed under
   * `role`), to lay over a fresh DB read; undefined when no pending op touches
   * it. The latest op wins.
   */
  unreadFlag(m: { id: number; accountId: number }, role: string): boolean | undefined {
    let flag: boolean | undefined;
    for (const { readFlag: f } of this.#ops) {
      if (!f) continue;
      const hit = f.ids
        ? f.ids.includes(m.id)
        : f.role === role && (f.accountId == null || f.accountId === m.accountId);
      if (hit) flag = f.unread;
    }
    return flag;
  }

  /**
   * Whether a not-yet-settled "Delete all" op empties the folder this message
   * is listed under (`role`), so a reload (a sync's) keeps it hidden until the
   * server has emptied it.
   */
  folderHidden(m: { accountId: number }, role: string): boolean {
    return this.#ops.some(
      ({ hidesFolder: f }) =>
        f !== undefined && f.role === role && (f.accountId === null || f.accountId === m.accountId),
    );
  }

  /**
   * Drain the queue serially (one op fully settles before the next starts), so
   * exactly one mutation is ever in flight. Idempotent - a second caller
   * returns while the first is still draining.
   */
  async #drain() {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#ops.length) {
        const op = this.#ops[0];
        let ok = false;
        for (let attempt = 1; attempt <= MAX_OP_ATTEMPTS; attempt++) {
          try {
            await op.run();
            ok = true;
            break;
          } catch (e) {
            if (attempt < MAX_OP_ATTEMPTS) await backoff(attempt * 500);
            else {
              void invoke('logs_add', {
                level: 'error',
                source: 'ui',
                message: `queued ${op.label} failed after ${MAX_OP_ATTEMPTS} tries: ${String(e)}`,
              });
            }
          }
        }
        this.#ops.shift();
        // Stop hiding the op's rows whatever the outcome: gone-for-good on
        // success, or free for the next sync to bring back on final failure.
        for (const id of op.removes) this.hidden.delete(id);
        if (!ok) this.#showError();
        this.#settled(op, ok);
      }
    } finally {
      this.#draining = false;
    }
  }

  #showError() {
    clearTimeout(this.#errorTimer);
    this.error = this.#context.t(
      'An action could not be completed - the next update will put it right.',
      "Une action n'a pas pu être effectuée - la prochaine mise à jour corrigera l'affichage.",
      'Eine Aktion konnte nicht abgeschlossen werden - die nächste Aktualisierung bringt das in Ordnung.',
      'No se pudo completar una acción - la próxima actualización lo corregirá.',
      '操作を完了できませんでした：次回の更新で修正されます。',
    );
    this.#errorTimer = setTimeout(() => (this.error = ''), 10000);
  }
}
