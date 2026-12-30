// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit test: the errors of the IMAP operations the user sees (imapOps.ts) read
// in the request's language; the folder name and the IMAP command stay as
// they are.
//==============================================================================

import { describe, expect, it } from 'vitest';
import type { ImapFlow } from 'imapflow';
import { ContextServer } from '../context';
import { appendDraft, fetchRaw, moveMessage } from './imapOps';

/**
 * A session whose server carries out nothing: no message, every MOVE and
 * APPEND refused.
 */
const refusingClient = {
  mailboxOpen: async () => ({ exists: 0 }),
  fetchOne: async () => false,
  messageMove: async () => false,
  append: async () => false,
} as unknown as ImapFlow;

describe('IMAP operation errors', () => {
  const es = ContextServer.createBasic('es');

  it('words them in the language of the request', async () => {
    await expect(fetchRaw(refusingClient, 'INBOX', 42, es)).rejects.toThrow(
      'el mensaje (UID 42) ya no está en el servidor',
    );
    await expect(moveMessage(refusingClient, 'INBOX', 42, 'Spam', es)).rejects.toThrow(
      'falló MOVE hacia Spam',
    );
    await expect(moveMessage(refusingClient, 'INBOX', 0, 'Spam', es)).rejects.toThrow(
      'UID no válido: 0',
    );
    await expect(appendDraft(refusingClient, 'Drafts', Buffer.from('x'), es)).rejects.toThrow(
      'falló APPEND hacia Drafts',
    );
  });
});
