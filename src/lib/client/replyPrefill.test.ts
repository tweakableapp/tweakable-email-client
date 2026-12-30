// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for replyPrefill.ts: the compose window's prefill for
// Continue-draft, Reply, Reply to all and Forward (recipients, From, subject
// prefix, quoted body).
//==============================================================================

import { describe, expect, it } from 'vitest';
import type { Context } from '$lib/common/context.svelte';
import { translate, type Lang } from '../common/i18n';
import type { Message, TreeAccount } from './mailTypes';
import {
  accountRecipient,
  draftPrefill,
  forwardPrefill,
  replyAllMakesSense,
  replyPrefill,
  textToHtml,
} from './replyPrefill';

/**
 * A Context in `lang`: the app's own translate().
 */
const contextIn = (lang: Lang) =>
  ({
    t: (...texts: [string, string, string, string, string]) => translate(lang, ...texts),
    getCurrentLang: () => lang,
  }) as unknown as Context;
const en = contextIn('en');
const fr = contextIn('fr');
const ja = contextIn('ja');

const account: TreeAccount = {
  id: 1,
  name: 'Main',
  username: 'me@example.com',
  identities: [
    { id: 1, email: 'me@example.com', isDefault: true },
    { id: 2, email: 'Alias@Example.org' },
  ],
};

function msg(over: Partial<Message> = {}): Message {
  return {
    id: 7,
    accountId: 1,
    accountName: 'Main',
    folderId: 1,
    uid: 1,
    sender: 'Bob Example <bob@example.com>',
    recipient: 'me@example.com',
    recipients: ['alias@example.org', 'Carol <carol@example.com>'],
    cc: ['me@example.com', 'Dan <dan@example.com>', 'carol@example.com'],
    replyTo: '',
    subject: 'Lunch',
    internalDate: 1_700_000_000,
    sentDate: 1_700_000_000,
    unread: false,
    flagged: false,
    sizeBytes: 1,
    hasAttachments: false,
    bodyLoaded: true,
    body: 'Hi <you>\nline two',
    bodyHtml: '',
    attachments: [],
    ...over,
  };
}

describe('replyPrefill', () => {
  it('replies to the sender, from the identity the message was delivered to', () => {
    const p = replyPrefill(en, msg(), account, false);
    expect(p.mode).toBe('reply');
    expect(p.to).toEqual(['bob@example.com']);
    expect(p.cc).toEqual([]);
    // The alias was in To: the reply goes out from it, as configured
    // (lowercased for matching).
    expect(p.fromEmail).toBe('alias@example.org');
    expect(p.subject).toBe('Re: Lunch');
    expect(p.sourceId).toBeNull();
  });

  it('prefers the Reply-To and does not grow "Re: Re:"', () => {
    const p = replyPrefill(
      en,
      msg({ replyTo: 'List <list@example.net>', subject: 'RE: Lunch' }),
      account,
      false,
    );
    expect(p.to).toEqual(['list@example.net']);
    expect(p.subject).toBe('RE: Lunch');
  });

  it('reply-all keeps To and Cc without our own addresses or duplicates', () => {
    const p = replyPrefill(en, msg(), account, true);
    expect(p.mode).toBe('replyAll');
    expect(p.to).toEqual(['bob@example.com', 'carol@example.com']);
    expect(p.cc).toEqual(['dan@example.com']);
  });

  it('quotes the plain body escaped, under an escaped attribution line', () => {
    const p = replyPrefill(en, msg({ sender: '"A & B" <ab@example.com>' }), account, false);
    expect(p.bodyHtml.startsWith('<p><br></p><p>On ')).toBe(true);
    expect(p.bodyHtml).toContain('&quot;A &amp; B&quot; &lt;ab@example.com&gt; wrote:');
    expect(p.bodyHtml).toContain('<blockquote');
    expect(p.bodyHtml).toContain('Hi &lt;you&gt;<br>line two</blockquote>');
  });

  it('writes the attribution in French', () => {
    expect(replyPrefill(fr, msg(), account, false).bodyHtml).toContain('a écrit :');
  });

  it('writes the attribution in Japanese, keeping "Re: "', () => {
    const p = replyPrefill(ja, msg(), account, false);
    expect(p.bodyHtml).toContain('さんが書きました：');
    expect(p.subject).toBe('Re: Lunch');
  });

  it('does not add "Re: " before a German "AW: "', () => {
    expect(replyPrefill(en, msg({ subject: 'AW: x' }), account, false).subject).toBe('AW: x');
  });
});

describe('forwardPrefill', () => {
  it('forwards with no recipients, the header block and the attachments', () => {
    const files = [{ path: '/tmp/a.pdf', name: 'a.pdf', size: 3 }];
    const p = forwardPrefill(en, msg({ bodyHtml: '<p>html body</p>' }), account, files);
    expect(p).toMatchObject({ mode: 'forward', to: [], cc: [], subject: 'Fwd: Lunch' });
    expect(p.attachments).toBe(files);
    expect(p.bodyHtml).toContain('<div>---------- Forwarded message ----------</div>');
    expect(p.bodyHtml).toContain('<div>From: Bob Example &lt;bob@example.com&gt;</div>');
    expect(p.bodyHtml.endsWith('<p><br></p><p>html body</p>')).toBe(true);
  });

  it('keeps an existing Fwd / TR prefix and uses the French one', () => {
    expect(forwardPrefill(en, msg({ subject: 'Fw: x' }), account, []).subject).toBe('Fw: x');
    expect(forwardPrefill(fr, msg(), account, []).subject).toBe('Tr: Lunch');
    expect(forwardPrefill(fr, msg({ subject: 'TR : x' }), account, []).subject).toBe('TR : x');
  });

  it('keeps "Fwd: " in Japanese and writes its header the Japanese way', () => {
    const p = forwardPrefill(
      ja,
      msg({ recipients: ['a@example.com', 'b@example.com'] }),
      account,
      [],
    );
    expect(p.subject).toBe('Fwd: Lunch');
    expect(p.bodyHtml).toContain('<div>宛先：a@example.com、b@example.com</div>');
  });
});

describe('the other helpers', () => {
  it('falls back to the default identity when none of ours is in To / Cc', () => {
    const m = msg({ recipients: ['list@example.net'], cc: [] });
    expect(accountRecipient(m, account)).toBe('me@example.com');
    expect(accountRecipient(m, undefined)).toBe('me@example.com'); // m.recipient
  });

  it('reopens a draft as stored, replacing it on save', () => {
    const p = draftPrefill(msg({ sender: 'Me <me@example.com>' }));
    expect(p).toMatchObject({ fromEmail: 'me@example.com', subject: 'Lunch', sourceId: 7 });
    expect(p.bodyHtml).toBe('Hi &lt;you&gt;<br>line two');
  });

  it('turns plain text into HTML and knows when reply-all applies', () => {
    expect(textToHtml('  ')).toBe('');
    expect(textToHtml('a & b\r\nc')).toBe('a &amp; b<br>c');
    expect(replyAllMakesSense(msg({ recipients: ['me@example.com'], cc: [] }))).toBe(false);
    expect(replyAllMakesSense(msg())).toBe(true);
  });
});
