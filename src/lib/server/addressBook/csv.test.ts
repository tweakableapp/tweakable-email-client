// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the address-book CSV import (parseCsv + the Thunderbird
// "Export -> CSV" mapping).
// Pure parsing - no database, no file.
//==============================================================================

import { describe, expect, it } from 'vitest';

import { ContextServer } from '../context';
import { parseCsv, parseThunderbirdContactsCsv } from './addressBookService';

const context = ContextServer.createBasic('en');

describe('parseCsv', () => {
  it('handles quotes, escaped quotes, embedded newlines and every line ending', () => {
    const text = '﻿a,"b, with comma","say ""hi"""\r\n"multi\nline",x,\ny,z,last';
    expect(parseCsv(text)).toEqual([
      ['a', 'b, with comma', 'say "hi"'],
      ['multi\nline', 'x', ''],
      ['y', 'z', 'last'],
    ]);
  });

  it('returns nothing for an empty file', () => {
    expect(parseCsv('')).toEqual([]);
  });
});

describe('parseThunderbirdContactsCsv', () => {
  it('maps the columns by name and skips rows without an email', () => {
    const csv = [
      'First Name,Last Name,Display Name,Nickname,Primary Email,Notes',
      'Ann,Example,Ann Example,annie,ann@example.com,"met at, the fair"',
      'No,Mail,No Mail,,,',
      ',,,,bob@example.org,',
    ].join('\n');
    expect(parseThunderbirdContactsCsv(context, csv)).toEqual([
      { displayName: 'Ann Example', email: 'ann@example.com', notes: 'annie met at, the fair' },
      { displayName: '', email: 'bob@example.org', notes: '' },
    ]);
  });

  it('refuses a CSV without a Primary Email column', () => {
    expect(() => parseThunderbirdContactsCsv(context, 'Name,Mail\na,b')).toThrow(
      'There is no "Primary Email" column in the CSV.',
    );
    expect(() => parseThunderbirdContactsCsv(context, '')).toThrow('The CSV file is empty.');
  });
});
