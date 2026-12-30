// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// printMessage.ts - the document a printed message is made of: a header
// (subject, From, To, Cc, date, attachment names) over the message body. The
// main process prints it from a hidden window with JavaScript OFF
// (electron/email-client.cjs, `email:print`), and the body goes through the
// same hardening as the reading pane's sealed frame (parseMessageBody +
// messageCsp in messageHtml.ts), so a printed message can no more run a script
// or reach a host than a displayed one.
//==============================================================================

import { formatDateIn } from '../common/dateLocale';
import { listText } from '../common/format';
import { translate } from '../common/i18n';
import { fontStack } from './msgFont';
import { emailBodyStyle, messageCsp, parseMessageBody } from './messageHtml';

/**
 * What printing needs from a message (the page's Message has more).
 */
export type PrintableMessage = {
  subject: string;
  sender: string;
  recipients: string[];
  cc: string[];
  sentDate: number;
  internalDate: number;
  body: string;
  bodyHtml: string;
  attachments: { filename: string }[];
};

export type PrintOptions = {
  /**
   * The sender may load remote images (through the app's image proxy), as on
   * screen.
   */
  allowRemote: boolean;
  /**
   * The preferred message font ('' = the system font) and whether it is forced
   * over the sender's.
   */
  fontName: string;
  forceFont: boolean;
  /**
   * The interface language (i18n.ts LANGS): the header labels and the date.
   */
  lang: string;
};

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The prepared parts of the document: everything already safe to paste as HTML
 * except the header values, which printDocument escapes itself. Split from
 * buildPrintDocument so the assembly can be tested without a DOM (the HTML body
 * needs DOMParser).
 */
export type PrintParts = {
  title: string;
  header: { label: string; value: string }[];
  /**
   * hardened HTML, or '' for a plain-text message
   */
  bodyHtml: string;
  /**
   * the email's own <body> styling ('' = none)
   */
  bodyStyle: string;
  /**
   * the plain-text body, shown when bodyHtml is ''
   */
  bodyText: string;
  allowRemote: boolean;
  /**
   * the CSS font-family stack of the message
   */
  family: string;
  forceFont: boolean;
};

export function printDocument(p: PrintParts): string {
  const rows = p.header
    .map(
      (h) =>
        `<tr><th>${escapeHtml(h.label)}</th><td>${escapeHtml(h.value).replace(/\n/g, '<br />')}</td></tr>`,
    )
    .join('\n');
  // The forced favorite font, as on screen (MessageFrame's forceDefaultFont):
  // monospace stays monospace.
  const fontOverride = p.forceFont
    ? `
  .msg-body, .msg-body * { font-family: ${p.family} !important; }
  .msg-body pre, .msg-body pre *, .msg-body code, .msg-body code *, .msg-body kbd,
  .msg-body kbd *, .msg-body samp, .msg-body samp *, .msg-body tt, .msg-body tt * {
    font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace !important;
  }`
    : '';
  const emailBody = p.bodyStyle === '' ? '' : `\n  .msg-body { ${p.bodyStyle}; }`;
  const body =
    p.bodyHtml !== ''
      ? `<div class="msg-body">${p.bodyHtml}</div>`
      : `<div class="msg-body msg-text">${escapeHtml(p.bodyText)}</div>`;
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${messageCsp(p.allowRemote)}" />
<title>${escapeHtml(p.title)}</title>
<style>
  @page { margin: 15mm; }
  html, body { margin: 0; padding: 0; background: #ffffff; color: #1a1a1a; }
  .print-head {
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
    font-size: 10pt;
    color: #1a1a1a;
    border-bottom: 1px solid #888888;
    padding-bottom: 8pt;
    margin-bottom: 12pt;
  }
  .print-head h1 { font-size: 14pt; margin: 0 0 6pt; overflow-wrap: break-word; }
  .print-head table { border-collapse: collapse; }
  .print-head th {
    text-align: left;
    vertical-align: top;
    font-weight: 600;
    padding: 1pt 10pt 1pt 0;
    white-space: nowrap;
  }
  .print-head td { padding: 1pt 0; overflow-wrap: anywhere; }
  .msg-body {
    font-family: ${p.family};
    font-size: 10.5pt;
    line-height: 1.5;
    overflow-wrap: break-word;
  }${emailBody}${fontOverride}
  .msg-text { white-space: pre-wrap; }
  .msg-body img { max-width: 100%; height: auto; }
  a[href] { text-decoration: underline; }
</style>
</head>
<body>
<div class="print-head">
<h1>${escapeHtml(p.title)}</h1>
<table>
${rows}
</table>
</div>
${body}
</body>
</html>`;
}

/**
 * The full print document of a message (needs a DOM: the HTML body is parsed +
 * hardened).
 */
export function buildPrintDocument(m: PrintableMessage, o: PrintOptions): string {
  const t = (en: string, fr: string, de: string, es: string, ja: string) =>
    translate(o.lang, en, fr, de, es, ja);
  const secs = m.sentDate || m.internalDate;
  const date = secs
    ? formatDateIn(o.lang, secs, {
        dateStyle: 'full',
        timeStyle: 'short',
        hourCycle: 'h23', // 24h, like the rest of the app
      })
    : '';
  const header: PrintParts['header'] = [
    { label: t('From', 'De', 'Von', 'De', '差出人'), value: m.sender },
  ];
  if (m.recipients.length)
    header.push({
      label: t('To', 'À', 'An', 'Para', '宛先'),
      value: listText({ t }, m.recipients),
    });
  if (m.cc.length)
    header.push({ label: t('Cc', 'Cc', 'Cc', 'CC', 'CC'), value: listText({ t }, m.cc) });
  if (date) header.push({ label: t('Date', 'Date', 'Datum', 'Fecha', '日付'), value: date });
  if (m.attachments.length)
    header.push({
      label: t('Attachments', 'Pièces jointes', 'Anhänge', 'Archivos adjuntos', '添付ファイル'),
      value: m.attachments.map((a) => a.filename).join('\n'),
    });
  let bodyHtml = '';
  let bodyStyle = '';
  if (m.bodyHtml.trim() !== '') {
    const doc = parseMessageBody(m.bodyHtml, o.allowRemote);
    bodyHtml = doc.head.innerHTML + doc.body.innerHTML;
    bodyStyle = emailBodyStyle(doc.body);
  }
  return printDocument({
    title:
      m.subject.trim() ||
      t('(no subject)', '(sans objet)', '(kein Betreff)', '(sin asunto)', '（件名なし）'),
    header,
    bodyHtml,
    bodyStyle,
    bodyText: m.body,
    allowRemote: o.allowRemote,
    family: fontStack(o.fontName),
    forceFont: o.forceFont,
  });
}
