// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit test for fileInfos (sys.ts): files opened with the app become a new
// message's attachments, so only real files pass - folders and missing paths
// are left out.
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { fileInfos } from './sys';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'email-sys-unit-'));
  writeFileSync(join(dir, 'report.pdf'), 'pdf bytes');
  mkdirSync(join(dir, 'folder'));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('fileInfos', () => {
  it('keeps the regular files, with their name and size', () => {
    expect(
      fileInfos([join(dir, 'report.pdf'), join(dir, 'folder'), join(dir, 'missing.txt')]),
    ).toEqual([{ path: join(dir, 'report.pdf'), name: 'report.pdf', size: 9 }]);
  });
});
