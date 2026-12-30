// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license

import { describe, expect, it } from 'vitest';
import { buildPrintDocument, escapeHtml, printDocument, type PrintParts } from './printMessage';

const parts = (over: Partial<PrintParts> = {}): PrintParts => ({
  title: 'Lunch on Friday',
  header: [
    { label: 'From', value: 'Ann <ann@example.com>' },
    { label: 'To', value: 'bob@example.com' },
  ],
  bodyHtml: '',
  bodyStyle: '',
  bodyText: 'Hello',
  allowRemote: false,
  family: 'system-ui',
  forceFont: false,
  ...over,
});

describe('printDocument', () => {
  it('escapes the title, the header values and a plain-text body', () => {
    const html = printDocument(
      parts({
        title: '<script>alert(1)</script>',
        header: [{ label: 'From', value: 'Ann <ann@example.com>' }],
        bodyText: '<img src=x onerror=alert(1)>\nline 2',
      }),
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('<title>&lt;script&gt;alert(1)&lt;/script&gt;</title>');
    expect(html).toContain('Ann &lt;ann@example.com&gt;');
    expect(html).toContain(
      '<div class="msg-body msg-text">&lt;img src=x onerror=alert(1)&gt;\nline 2</div>',
    );
  });

  it('carries the no-script CSP, with the image proxy only when allowed', () => {
    const blocked = printDocument(parts());
    expect(blocked).toContain("script-src 'none'");
    expect(blocked).toContain('img-src data:;');
    const allowed = printDocument(parts({ allowRemote: true }));
    expect(allowed).toMatch(/img-src data: [^;]*;/);
  });

  it('uses the prepared HTML body when there is one, with the email body style', () => {
    const html = printDocument(
      parts({ bodyHtml: '<p>Hi <b>there</b></p>', bodyStyle: 'background-color: #000' }),
    );
    expect(html).toContain('<div class="msg-body"><p>Hi <b>there</b></p></div>');
    expect(html).toContain('.msg-body { background-color: #000; }');
    expect(html).not.toContain('msg-text">');
  });

  it('forces the favorite font only when asked', () => {
    expect(printDocument(parts())).not.toContain('!important');
    expect(printDocument(parts({ forceFont: true, family: "'Inter', system-ui" }))).toContain(
      ".msg-body, .msg-body * { font-family: 'Inter', system-ui !important; }",
    );
  });

  it('turns line breaks of a header value into <br />', () => {
    const html = printDocument(
      parts({ header: [{ label: 'Attachments', value: 'a.pdf\nb & c.png' }] }),
    );
    expect(html).toContain('<td>a.pdf<br />b &amp; c.png</td>');
  });
});

describe('escapeHtml', () => {
  it('escapes the five HTML-special characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
  });
});

describe('buildPrintDocument', () => {
  it("labels the header in the user's language, Cc included", () => {
    const html = buildPrintDocument(
      {
        subject: 'Lunch',
        sender: 'ann@example.com',
        recipients: ['bob@example.com'],
        cc: ['carl@example.com', 'dan@example.com'],
        sentDate: 0,
        internalDate: 0,
        body: 'Hello',
        bodyHtml: '',
        attachments: [],
      },
      { allowRemote: false, fontName: '', forceFont: false, lang: 'ja' },
    );
    expect(html).toContain('<tr><th>宛先</th><td>bob@example.com</td></tr>');
    expect(html).toContain('<tr><th>CC</th><td>carl@example.com、dan@example.com</td></tr>');
  });
});
