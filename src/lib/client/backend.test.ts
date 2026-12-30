// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit test: a backend command's own fallback errors (backend.ts) - the
// backend unreachable, or an error answer with no text - read in the
// interface language; the backend's own error text is passed on as it is.
//==============================================================================

import { afterEach, describe, expect, it, vi } from 'vitest';
import { invokeStrict, setBackendLang } from './backend';

afterEach(() => {
  vi.unstubAllGlobals();
  setBackendLang('en');
});

describe('invokeStrict', () => {
  it("words an unreachable backend in the user's language", async () => {
    setBackendLang('es');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(invokeStrict('messages_list')).rejects.toThrow(
      'no se puede conectar con el backend de la app (TypeError: Failed to fetch)',
    );
  });

  it('words an error answer without a text, keeps one with a text', async () => {
    setBackendLang('es');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('', { status: 500 }))
        .mockResolvedValueOnce(
          Response.json({ error: 'Esa cuenta ya no existe.' }, { status: 400 }),
        ),
    );
    await expect(invokeStrict('message_delete')).rejects.toThrow('falló message_delete (HTTP 500)');
    await expect(invokeStrict('message_delete')).rejects.toThrow('Esa cuenta ya no existe.');
  });
});
