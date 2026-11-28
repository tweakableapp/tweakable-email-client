// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for senderChoice.svelte.ts: the grains offered for a sender rule,
// and the "Not spam" / "Block sender" choice flow. The unit tests run without
// the Svelte compiler, so `$state` is stood in by a plain value (the tests read
// the fields, not their reactivity).
//==============================================================================

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '$lib/common/context.svelte';

vi.stubGlobal('$state', <T>(v: T) => v);
const { SenderChoice, scopeOptions } = await import('./senderChoice.svelte');

const context = { t: (en: string) => en } as unknown as Context;
const scopes = (over: object = {}) => ({
  address: 'ann@mail.example.co.uk',
  sendingDomain: 'mail.example.co.uk',
  registrableDomain: 'example.co.uk',
  isFreemail: false,
  ...over,
});

let reply: unknown;
const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: reply })));
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
});

describe('scopeOptions', () => {
  it('offers the address, the sending domain and the registrable domain', () => {
    expect(scopeOptions(context, 'ann@mail.example.co.uk', scopes()).map((o) => o.key)).toEqual([
      'ann@mail.example.co.uk',
      'mail.example.co.uk',
      'example.co.uk',
    ]);
  });

  it('dedupes the domains and offers no domain for a freemail sender', () => {
    const same = scopes({ sendingDomain: 'example.com', registrableDomain: 'example.com' });
    expect(scopeOptions(context, 'a@example.com', same).map((o) => o.key)).toEqual([
      'a@example.com',
      'example.com',
    ]);
    expect(scopeOptions(context, 'a@gmail.com', scopes({ isFreemail: true }))).toHaveLength(1);
    expect(scopeOptions(context, '', null)).toEqual([]);
  });
});

describe('SenderChoice', () => {
  it('applies the address at once when there is no domain to choose', async () => {
    const applied: [string, number][] = [];
    const c = new SenderChoice(context, (key, id) => applied.push([key, id]));
    reply = scopes({ isFreemail: true });
    await c.start(3, 'a@gmail.com');
    expect(applied).toEqual([['a@gmail.com', 3]]);
    expect(c.open).toBe(false);
  });

  it('opens the chooser on a domain choice, then applies the picked grain', async () => {
    const applied: [string, number][] = [];
    const c = new SenderChoice(context, (key, id) => applied.push([key, id]));
    reply = scopes();
    await c.start(4, 'ann@mail.example.co.uk');
    expect(c.open).toBe(true);
    expect(c.options).toHaveLength(3);
    c.choose('example.co.uk');
    expect(c.open).toBe(false);
    expect(applied).toEqual([['example.co.uk', 4]]);
  });

  it('drops a lookup superseded by reset (another message opened)', async () => {
    const applied: unknown[] = [];
    const c = new SenderChoice(context, (key, id) => applied.push([key, id]));
    reply = scopes();
    const pending = c.start(5, 'ann@mail.example.co.uk');
    c.reset();
    await pending;
    expect(c.open).toBe(false);
    expect(applied).toEqual([]);
  });
});
