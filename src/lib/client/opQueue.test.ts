// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for opQueue.svelte.ts: the optimistic action queue (serial drain,
// retries, the hidden rows, the badge deltas, the final-failure note). The unit
// tests run without the Svelte compiler, so `$state` is stood in by a plain
// value (the tests read the fields, not their reactivity).
//==============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '$lib/common/context.svelte';

vi.stubGlobal('$state', <T>(v: T) => v);
const { OpQueue } = await import('./opQueue.svelte');

const context = { t: (en: string) => en } as unknown as Context;
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: null })));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});
afterEach(() => vi.useRealTimers());

function setup() {
  const applied: unknown[] = [];
  const settled: [string, boolean][] = [];
  const q = new OpQueue(
    context,
    (adjs) => applied.push(adjs),
    (op, ok) => settled.push([op.label, ok]),
  );
  return { q, applied, settled };
}

describe('OpQueue', () => {
  it('applies the badge deltas at once and keeps them pending until the op settles', async () => {
    const { q, applied, settled } = setup();
    let finish!: () => void;
    const adjs = [{ role: 'inbox', accountId: 1, delta: -1 }];
    q.hidden.add(5);
    q.enqueue({
      removes: [5],
      unread: adjs,
      label: 'delete',
      run: () => new Promise<void>((r) => (finish = r)),
    });
    expect(applied).toEqual([adjs]);
    expect(q.pendingUnread()).toEqual(adjs);
    expect(q.hidden.has(5)).toBe(true);
    finish();
    await vi.runAllTimersAsync();
    expect(q.pendingUnread()).toEqual([]);
    expect(q.hidden.has(5)).toBe(false);
    expect(settled).toEqual([['delete', true]]);
    expect(q.error).toBe('');
  });

  it('runs one op at a time, in order', async () => {
    const { q, settled } = setup();
    const order: string[] = [];
    let finishA!: () => void;
    q.enqueue({
      removes: [],
      label: 'a',
      run: () => new Promise<void>((r) => (finishA = () => (order.push('a'), r()))),
    });
    q.enqueue({ removes: [], label: 'b', run: async () => void order.push('b') });
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toEqual([]); // b waits for a
    finishA();
    await vi.runAllTimersAsync();
    expect(order).toEqual(['a', 'b']);
    expect(settled.map(([l]) => l)).toEqual(['a', 'b']);
  });

  it('retries a failing op and succeeds without a note', async () => {
    const { q, settled } = setup();
    let calls = 0;
    q.enqueue({
      removes: [],
      label: 'spam',
      run: async () => {
        if (++calls < 4) throw new Error('blip');
      },
    });
    await vi.runAllTimersAsync();
    expect(calls).toBe(4);
    expect(settled).toEqual([['spam', true]]);
    expect(q.error).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives up after 4 tries: logs it, frees the rows, shows the note for 10 s', async () => {
    const { q, settled } = setup();
    q.hidden.add(9);
    const run = vi.fn(async () => {
      throw new Error('down');
    });
    q.enqueue({ removes: [9], label: 'delete', run });
    await vi.advanceTimersByTimeAsync(500 + 1000 + 1500);
    expect(run).toHaveBeenCalledTimes(4);
    expect(settled).toEqual([['delete', false]]);
    expect(q.hidden.has(9)).toBe(false);
    expect(q.error).toMatch(/could not be completed/);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/cmd/logs_add');
    expect(String(init.body)).toContain('queued delete failed after 4 tries: Error: down');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(q.error).toBe('');
  });

  it('keeps a pending read flag over a reload until the op settles, the latest op winning', async () => {
    const { q } = setup();
    let finish!: () => void;
    q.enqueue({
      removes: [],
      readFlag: { ids: [7], unread: false },
      label: 'mark read #7',
      run: () => new Promise<void>((r) => (finish = r)),
    });
    q.enqueue({
      removes: [],
      readFlag: { role: 'inbox', accountId: 2, unread: true },
      label: 'folder',
      run: async () => {},
    });
    expect(q.unreadFlag({ id: 7, accountId: 1 }, 'inbox')).toBe(false);
    expect(q.unreadFlag({ id: 7, accountId: 2 }, 'inbox')).toBe(true);
    expect(q.unreadFlag({ id: 8, accountId: 2 }, 'spam')).toBeUndefined();
    finish();
    await vi.runAllTimersAsync();
    expect(q.unreadFlag({ id: 7, accountId: 1 }, 'inbox')).toBeUndefined();
  });

  it('hides an emptied folder over a reload until its "Delete all" settles', async () => {
    const { q } = setup();
    let finish!: () => void;
    q.enqueue({
      removes: [],
      hidesFolder: { role: 'spam', accountId: 1 },
      label: 'empty spam #1',
      run: () => new Promise<void>((r) => (finish = r)),
    });
    expect(q.folderHidden({ accountId: 1 }, 'spam')).toBe(true);
    expect(q.folderHidden({ accountId: 2 }, 'spam')).toBe(false);
    expect(q.folderHidden({ accountId: 1 }, 'trash')).toBe(false);
    q.enqueue({
      removes: [],
      hidesFolder: { role: 'trash', accountId: null },
      label: 'empty trash',
      run: async () => {},
    });
    expect(q.folderHidden({ accountId: 2 }, 'trash')).toBe(true);
    finish();
    await vi.runAllTimersAsync();
    expect(q.folderHidden({ accountId: 1 }, 'spam')).toBe(false);
    expect(q.folderHidden({ accountId: 2 }, 'trash')).toBe(false);
  });
});
