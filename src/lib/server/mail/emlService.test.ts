// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for .eml files (emlService.ts): a saved message file is recognized
// (and a stray PDF / mbox is not), gets CRLF line ends for the IMAP APPEND
// without touching 8-bit bytes, gets a sane file name, and opens in the viewer
// with its headers, body and attachments - the attachment bytes served back
// from the opened-file store.
//==============================================================================

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContextServer } from '../context';
import {
  emlAttachmentContent,
  emlClose,
  emlFileName,
  emlOpen,
  emlSource,
  looksLikeMessage,
  withCrlf,
} from './emlService';
import { buildMessage } from './mimeBuild';

let tmpDir: string;
const context = ContextServer.createBasic('en');

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'tweakable-eml-unit-'));
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('recognizing a message file', () => {
  it('accepts a header block naming a sender / date / subject', () => {
    expect(looksLikeMessage(Buffer.from('From: a@example.com\r\nSubject: Hi\r\n\r\nBody'))).toBe(
      true,
    );
    expect(looksLikeMessage(Buffer.from('Received: x\nDate: Mon, 1 Jan 2024\n\nBody'))).toBe(true);
  });

  it('refuses other files, and an mbox (a mailbox, not one message)', () => {
    expect(looksLikeMessage(Buffer.from('%PDF-1.7\n...'))).toBe(false);
    expect(
      looksLikeMessage(Buffer.from('From a@example.com Mon Jan 1\nFrom: a@example.com\n')),
    ).toBe(false);
    expect(looksLikeMessage(Buffer.from('X-Only: header\n\nno sender, date or subject'))).toBe(
      false,
    );
  });
});

describe('preparing a file for the APPEND', () => {
  it('turns bare LFs into CRLFs, keeps existing CRLFs and 8-bit bytes', () => {
    const raw = Buffer.concat([
      Buffer.from('Subject: x\nFrom: a@example.com\r\n\nCaf'),
      Buffer.from([0xe9]),
      Buffer.from('\n'),
    ]);
    const out = withCrlf(raw);
    expect(out.toString('latin1')).toBe('Subject: x\r\nFrom: a@example.com\r\n\r\nCafé\r\n');
    expect(out.includes(Buffer.from([0xe9]))).toBe(true);
  });
});

describe('the saved file name', () => {
  it('comes from the subject, made safe, with .eml', () => {
    expect(emlFileName('Invoice 2026/10')).toMatch(/^Invoice 2026.10\.eml$/);
    expect(emlFileName('   ')).toBe('message.eml');
    expect(emlFileName('x'.repeat(300)).length).toBeLessThanOrEqual(124);
  });
});

describe('viewing an opened file', () => {
  it('shows its headers, body and attachments, and serves the attachment bytes', async () => {
    const raw = await buildMessage({
      fromName: 'Ann',
      fromEmail: 'ann@example.com',
      to: ['bob@example.com'],
      cc: [],
      subject: 'Saved message',
      bodyHtml: '<p>Hello from a file</p>',
      attachments: [
        { filename: 'notes.txt', contentType: 'text/plain', content: Buffer.from('the notes') },
      ],
    });
    const file = join(tmpDir, 'saved.eml');
    writeFileSync(file, raw);

    const opened = await emlOpen(context, file);
    expect(opened.fileName).toBe('saved.eml');
    expect(opened.subject).toBe('Saved message');
    expect(opened.sender).toContain('ann@example.com');
    expect(opened.recipients.join(',')).toContain('bob@example.com');
    expect(opened.bodyHtml).toContain('Hello from a file');
    expect(opened.attachments.map((a) => a.filename)).toEqual(['notes.txt']);

    const b64 = await emlAttachmentContent(context, opened.token, opened.attachments[0].id);
    expect(Buffer.from(b64, 'base64').toString()).toBe('the notes');
    expect(emlSource(context, opened.token)).toContain('Subject: Saved message');

    emlClose(opened.token);
    expect(() => emlSource(context, opened.token)).toThrow(/no longer open/);
  });

  it('refuses a file that is not a message', async () => {
    const file = join(tmpDir, 'photo.eml');
    writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    await expect(emlOpen(context, file)).rejects.toThrow(/not an email message/);
  });
});
