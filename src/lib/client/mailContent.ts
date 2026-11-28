// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailContent.ts - small helpers about a message's content, shared by the main
// view (src/routes/+page.svelte), the reply prefill (replyPrefill.ts) and the
// .eml viewer (EmlViewer.svelte).
//==============================================================================

/**
 * Split a "Display Name <addr@host>" string into its parts so the header can
 * emphasise the name and mute the address. A bare address yields no name.
 */
export function parseAddr(s: string): { name: string; email: string } {
  const m = s.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m && m[1]) return { name: m[1], email: m[2] };
  if (m) return { name: '', email: m[2] };
  return { name: '', email: s.trim() };
}

/**
 * Does this body reference anything the CSP's `img-src data:` refuses to load?
 * Only then is the yellow "images were blocked" bar worth showing - most mail
 * has no remote content at all, and a bar on every message would be noise.
 *
 * Parsed with an inert DOMParser (no script runs, no resource is fetched), and
 * it looks exactly where a mail can put an image: <img src/srcset>, the legacy
 * `background` attribute, and `url(...)` in inline styles or the message's own
 * style blocks. Anything whose URL is not a `data:` one is remote as far as the
 * CSP is concerned - including a relative or protocol-relative one, which the
 * frame cannot resolve either.
 * A false negative only means no bar (the image stays blocked), never a leak.
 *
 * `cid:` is the exception: it points at one of the message's OWN parts, so it
 * reaches no network. The backend already inlines those parts as `data:` URIs
 * (mimeParse.ts), so a `cid:` still in the body has no matching part. Counting
 * it would put up a bar whose Allow button could not make the image appear.
 */
export function hasBlockedRemoteContent(bodyHtml: string): boolean {
  if (!bodyHtml.trim()) return false;
  const doc = new DOMParser().parseFromString(bodyHtml, 'text/html');
  const remote = (u: string | null): boolean => {
    const v = (u ?? '').trim();
    return v !== '' && !/^(data|cid):/i.test(v);
  };
  for (const img of doc.querySelectorAll('img')) {
    if (remote(img.getAttribute('src')) || remote(img.getAttribute('srcset'))) return true;
  }
  for (const el of doc.querySelectorAll('[background]')) {
    if (remote(el.getAttribute('background'))) return true;
  }
  const css = [
    ...[...doc.querySelectorAll('[style]')].map((el) => el.getAttribute('style') ?? ''),
    ...[...doc.querySelectorAll('style')].map((el) => el.textContent ?? ''),
  ];
  return css.some((text) =>
    [...text.matchAll(/url\(\s*['"]?([^'")]*)/gi)].some((m) => remote(m[1])),
  );
}

/**
 * An .eml file opened for viewing (the backend's `eml_open`,
 * src/lib/server/mail/emlService.ts): what the viewer shows, plus the token its
 * other commands (source, attachments, import) take.
 */
export type EmlFile = {
  token: string;
  fileName: string;
  subject: string;
  sender: string;
  recipients: string[];
  cc: string[];
  replyTo: string;
  sentDate: number;
  bodyHtml: string;
  body: string;
  attachments: { id: number; filename: string; mimeType: string; sizeBytes: number }[];
};
