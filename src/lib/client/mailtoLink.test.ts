// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailtoLink.test.ts - a clicked `mailto:` link becomes the right new message.
//==============================================================================

import { describe, expect, it } from 'vitest';
import { parseMailto } from './mailtoLink';

describe('parseMailto', () => {
  it('reads the address, subject and body', () => {
    expect(
      parseMailto(
        'mailto:ann@example.com?subject=Lunch%20on%20Friday&body=Hi%20Ann%2C%0D%0ASee%20you',
      ),
    ).toEqual({
      to: ['ann@example.com'],
      cc: [],
      bcc: [],
      subject: 'Lunch on Friday',
      body: 'Hi Ann,\nSee you',
    });
  });

  it('takes several addresses, to= / cc= / bcc= fields and any case', () => {
    expect(
      parseMailto(
        'MAILTO:a@example.com,%20b@example.com?TO=c@example.com&cc=d@example.com,e@example.com&Bcc=f@example.com',
      ),
    ).toEqual({
      to: ['a@example.com', 'b@example.com', 'c@example.com'],
      cc: ['d@example.com', 'e@example.com'],
      bcc: ['f@example.com'],
      subject: '',
      body: '',
    });
  });

  it('keeps a + as a +, and a malformed escape as it is', () => {
    const f = parseMailto('mailto:ann+news@example.com?subject=A+B%ZZ');
    expect(f?.to).toEqual(['ann+news@example.com']);
    expect(f?.subject).toBe('A+B%ZZ');
  });

  it('accepts a link with no address (only a subject)', () => {
    expect(parseMailto('mailto:?subject=Hello')).toEqual({
      to: [],
      cc: [],
      bcc: [],
      subject: 'Hello',
      body: '',
    });
  });

  it('keeps the subject on one line and the first subject / body only', () => {
    const f = parseMailto('mailto:a@example.com?subject=One%0ATwo&subject=X&body=B1&body=B2');
    expect(f?.subject).toBe('One Two');
    expect(f?.body).toBe('B1');
  });

  it('drops empty and control-character addresses', () => {
    expect(parseMailto('mailto:,a@example.com,,b%0A@example.com')?.to).toEqual(['a@example.com']);
  });

  it('is null for anything that is not a mailto: link', () => {
    for (const link of ['https://example.com', 'mail:a@b', '', 'webcal://x']) {
      expect(parseMailto(link)).toBeNull();
    }
  });
});
