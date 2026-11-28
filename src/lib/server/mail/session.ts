// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// session.ts - open an authenticated IMAP session for an account, and the
// one-message-at-a-time mutation rail.
//==============================================================================

import type { ImapFlow } from 'imapflow';
import type { ContextServer } from '../context';
import { accountCreds, authFor, serverOf } from '../accounts/accountsService';
import type { Account } from '../accounts/accountsRepository';
import type { Auth } from './imapClient';
import { closeSession, connectWithRetry } from './imapClient';

/**
 * The auth an account needs right now (credentials decrypted, an OAuth token
 * minted/reused).
 */
export async function accountAuth(context: ContextServer, account: Account): Promise<Auth> {
  return authFor(context, account.id, await accountCreds(context, account));
}

/**
 * Run `fn` on a fresh authenticated session of `account`, logging out
 * afterwards whatever happens.
 * An aborted `signal` (the sync's Stop button) drops the connection at once:
 * the command in flight rejects, and so does every later one.
 */
export async function withSession<T>(
  context: ContextServer,
  account: Account,
  fn: (client: ImapFlow) => Promise<T>,
  auth?: Auth,
  signal?: AbortSignal,
): Promise<T> {
  const [host, port, user] = serverOf(context, account);
  const a = auth ?? (await accountAuth(context, account));
  signal?.throwIfAborted();
  const client = await connectUnlessStopped(connectWithRetry(host, port, user, a, context), signal);
  const onAbort = () => client.close();
  if (signal?.aborted) {
    client.close();
    signal.throwIfAborted();
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await fn(client);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // A stopped session is already closed: no polite LOGOUT on a dead socket.
    if (!signal?.aborted) await closeSession(client);
  }
}

/**
 * The connection, or a rejection as soon as `signal` aborts - so a Stop
 * answers at once even while a connection attempt still waits on the server
 * (the connection that lands afterwards is dropped).
 */
async function connectUnlessStopped(
  connecting: Promise<ImapFlow>,
  signal?: AbortSignal,
): Promise<ImapFlow> {
  if (!signal) return connecting;
  try {
    return await new Promise<ImapFlow>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      connecting.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  } catch (e) {
    if (signal.aborted) {
      connecting.then(
        (c) => c.close(),
        () => {},
      );
    }
    throw e;
  }
}

/**
 * withSession that a Stop can cut short: an aborted `signal` drops the
 * connection at once (the sync's Stop button).
 */
export function withStoppableSession<T>(
  context: ContextServer,
  account: Account,
  signal: AbortSignal,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  return withSession(context, account, fn, undefined, signal);
}

/**
 * TEMPORARY SAFETY RAIL: at most one mailbox mutation at a time, app-wide - a
 * bug can damage one message, never a batch. It WAITS rather than rejects: a
 * second mutation queues behind the first. (The page drains its optimistic
 * delete / spam / mark-read ops one at a time - opQueue.svelte.ts - so this is
 * normally uncontended.) Replace it with a real guarantee once multi-select /
 * batch actions exist.
 */
let rail: Promise<unknown> = Promise.resolve();

export function withMutationRail<T>(fn: () => Promise<T>): Promise<T> {
  const run = rail.then(fn, fn);
  rail = run.catch(() => {});
  return run;
}
