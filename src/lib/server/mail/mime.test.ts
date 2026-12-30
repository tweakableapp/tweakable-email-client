// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// Unit tests for the MIME layer: what the composer sends (mimeBuild.ts) must
// read back intact through the read side (mimeParse.ts) - inline images as cid:
// parts (shown back as data: URIs, never listed as attachments), real
// attachments listed + decodable, headers parsed for the list.
//==============================================================================

import { describe, expect, it } from 'vitest';

import { ContextServer } from '../context';
import { buildMessage, extractInlineImages, guessContentType, htmlToText } from './mimeBuild';
import {
  attachmentBytes,
  bareMessageId,
  headerBlockAuthenticated,
  messageIdOf,
  parseBody,
  parseHeaderBlock,
  sanitizeFilename,
} from './mimeParse';

/**
 * A 1x1 transparent PNG.
 */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('mimeBuild helpers', () => {
  it('rewrites data: images to cid: parts', () => {
    const { html, images } = extractInlineImages(
      `<p>Hi</p><img src="data:image/png;base64,${PNG_B64}"><img src="https://example.com/a.png">`,
    );
    expect(html).toContain('src="cid:img0@tweakable.local"');
    expect(html).toContain('src="https://example.com/a.png"');
    expect(images).toHaveLength(1);
    expect(images[0].contentType).toBe('image/png');
    expect(images[0].content.equals(Buffer.from(PNG_B64, 'base64'))).toBe(true);
  });

  it('derives a plain-text alternative', () => {
    const text = htmlToText('<p>Hello <b>world</b></p><p>Line&nbsp;two &amp; more</p>');
    expect(text).toContain('Hello world');
    expect(text).toContain('Line two & more');
    expect(text).not.toContain('<');
  });

  it('guesses a content type from the extension', () => {
    expect(guessContentType('report.PDF')).toBe('application/pdf');
    expect(guessContentType('noext')).toBe('application/octet-stream');
  });
});

describe('build -> parse round trip', () => {
  it('keeps headers, inline images and attachments', async () => {
    const raw = await buildMessage({
      fromName: 'Ann Example',
      fromEmail: 'ann@example.com',
      to: ['bob@example.org'],
      cc: ['carl@example.net'],
      subject: 'Bonjour - état du projet',
      bodyHtml: `<p>See the logo:</p><img src="data:image/png;base64,${PNG_B64}">`,
      attachments: [
        { filename: 'notes.txt', contentType: 'text/plain', content: Buffer.from('hello file') },
      ],
    });
    const wire = raw.toString('latin1');
    expect(wire).toContain('multipart/related');
    expect(wire).toContain('multipart/mixed');

    const head = await parseHeaderBlock(raw, ContextServer.createBasic('en'));
    expect(head.subject).toBe('Bonjour - état du projet');
    expect(head.sender).toBe('Ann Example <ann@example.com>');
    expect(head.recipients).toEqual(['bob@example.org']);
    expect(head.cc).toEqual(['carl@example.net']);
    expect(head.messageId).not.toBe('');
    expect(messageIdOf(raw)).toBe(head.messageId);

    const body = await parseBody(raw);
    // The inline image comes back as a data: URI and is NOT listed as an
    // attachment.
    expect(body.html).toContain('data:image/png;base64,');
    expect(body.html).not.toContain('cid:');
    expect(body.text).toContain('See the logo:');
    expect(body.attachments.map((a) => a[1])).toEqual(['notes.txt']);
    const [partIndex] = body.attachments[0];
    expect((await attachmentBytes(raw, partIndex)).toString()).toBe('hello file');
  });
});

describe('mimeParse helpers', () => {
  it('strips Message-ID brackets', () => {
    expect(bareMessageId(' <abc@example.com> ')).toBe('abc@example.com');
    expect(bareMessageId(undefined)).toBe('');
  });

  it('reads a folded Message-ID header', () => {
    const raw = Buffer.from('Subject: x\r\nMessage-ID:\r\n <folded@example.com>\r\n\r\nbody');
    expect(messageIdOf(raw)).toBe('folded@example.com');
  });

  it('only trusts dmarc=pass for the spam rescue', () => {
    const pass = Buffer.from(
      'Authentication-Results: mx.example.com;\r\n dkim=pass; spf=pass; dmarc=pass (p=NONE)\r\nSubject: x\r\n\r\n',
    );
    const dkimOnly = Buffer.from(
      'Authentication-Results: mx.example.com; dkim=pass; spf=pass\r\nSubject: x\r\n\r\n',
    );
    expect(headerBlockAuthenticated(pass)).toBe(true);
    expect(headerBlockAuthenticated(dkimOnly)).toBe(false);
    expect(headerBlockAuthenticated(Buffer.from('Subject: x\r\n\r\n'))).toBe(false);
  });

  it('sanitizes attachment file names', () => {
    expect(sanitizeFilename('../../etc/passwd')).not.toContain('/');
    expect(sanitizeFilename('a\\b:c.txt')).not.toMatch(/[\\:]/);
  });
});
