// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the pure sender helpers (senders.ts) and the folder-role
// detection (imapOps.ts detectRole) - both decide which mail the spam rescue /
// block list / image permissions apply to, and which server folder backs each
// pane role. No database, no network.
//==============================================================================

import { describe, expect, it } from 'vitest';

import { detectRole } from './imapOps';
import {
  isFreemail,
  matchesSenderSet,
  normalizeSender,
  registrableDomain,
  senderDomain,
  senderKeys,
  senderScopes,
} from './senders';

describe('sender keys', () => {
  it('normalizes an address, with or without a display name', () => {
    expect(normalizeSender('  Bob <Bob@Example.COM> ')).toBe('bob@example.com');
    expect(normalizeSender('ÉLodie@Exemple.fr')).toBe('élodie@exemple.fr');
    expect(normalizeSender('Example.com')).toBe('example.com');
    expect(normalizeSender('')).toBe('');
  });

  it('extracts the sending and registrable domains', () => {
    expect(senderDomain('a@Mail.Example.com')).toBe('mail.example.com');
    expect(senderDomain('no-at-sign')).toBe('');
    expect(registrableDomain('mail.example.com')).toBe('example.com');
    expect(registrableDomain('foo.example.co.uk')).toBe('example.co.uk');
    expect(registrableDomain('example.com')).toBe('example.com');
  });

  it('lists the keys a sender can match', () => {
    expect(senderKeys('x@news.example.com')).toEqual([
      'x@news.example.com',
      'news.example.com',
      'example.com',
    ]);
    expect(senderKeys('x@example.com')).toEqual(['x@example.com', 'example.com']);
  });

  it('matches an address or a domain entry', () => {
    const set = new Set(['friend@example.org', 'example.com']);
    expect(matchesSenderSet(set, 'Friend <FRIEND@example.org>')).toBe(true);
    expect(matchesSenderSet(set, 'no-reply-42@mail.example.com')).toBe(true);
    expect(matchesSenderSet(set, 'other@example.org')).toBe(false);
  });

  it('flags freemail providers so no domain-wide grain is offered', () => {
    expect(isFreemail('gmail.com')).toBe(true);
    expect(isFreemail('example.com')).toBe(false);
    expect(senderScopes('Someone@News.Example.com')).toEqual({
      address: 'someone@news.example.com',
      sendingDomain: 'news.example.com',
      registrableDomain: 'example.com',
      isFreemail: false,
    });
    expect(senderScopes('a@gmail.com').isFreemail).toBe(true);
  });
});

describe('detectRole', () => {
  it('fixes INBOX and trusts SPECIAL-USE attributes', () => {
    expect(detectRole('INBOX', '/', [])).toEqual(['inbox', true]);
    expect(detectRole('[Gmail]/Sent Mail', '/', ['sent'])).toEqual(['sent', true]);
    expect(detectRole('Bulk', '/', ['junk'])).toEqual(['spam', true]);
    expect(detectRole('Archive', '/', ['archive'])).toEqual(['backup', true]);
  });

  it('never maps All Mail', () => {
    expect(detectRole('[Gmail]/All Mail', '/', ['all'])).toEqual(['', false]);
  });

  it('falls back to the leaf name, English and French', () => {
    expect(detectRole('[Gmail]/Sent Mail', '/', [])).toEqual(['sent', false]);
    expect(detectRole('INBOX.Brouillons', '.', [])).toEqual(['drafts', false]);
    expect(detectRole('Courrier indésirable', '/', [])).toEqual(['spam', false]);
    expect(detectRole('Corbeille', '/', [])).toEqual(['trash', false]);
    expect(detectRole('Projects/2026', '/', [])).toEqual(['', false]);
  });
});
