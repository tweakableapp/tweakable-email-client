<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The shared reading-pane body renderer: it turns an untrusted HTML (or
  // plain-text) message body into the on-screen view. Mail, feeds and the .eml
  // viewer all render through it (inside <ReadingPane>) - feed entries are
  // untrusted remote HTML with the exact same threat model as email, so there
  // must be only one place that gets the sandboxing / remote-image handling
  // right.
  //
  // SECURITY: an HTML body is shown in an `<iframe sandbox="">` (empty = every
  // restriction on, no scripts) whose srcdoc also carries a strict CSP (see
  // htmlDocument). Remote images do NOT load unless `remoteAllowed` is set, and
  // even then they are rewritten to the app's image proxy (fetched server-side,
  // see src/lib/server/mail/imgproxy.ts) rather than letting the sealed frame
  // reach a host itself. See the long note over htmlDocument.
  //
  // BOUNDARY: this component is deliberately POLICY-FREE and DB-agnostic. It
  // takes `remoteAllowed` / `remoteBlocked` as inputs and, when the user clicks
  // the yellow bar's "Allow", just calls `onRequestAllowRemote`. WHO is
  // allowed, the chooser modal, and the storage all stay in the parent - so
  // mail keeps its per-sender permission table and the feeds view can supply
  // its own (simpler) policy, both feeding this one frame.
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { fontStack } from '$lib/client/msgFont';
  import { invoke } from '$lib/client/backend';
  import { emailBodyStyle, messageCsp, parseMessageBody } from '$lib/client/messageHtml';
  import { trackFrameHover } from '$lib/client/frameHover';
  import {
    oversizedInlineImages,
    registerInlineImages,
    swapInlineImages,
    type InlineImageMap,
  } from '$lib/client/inlineImages';

  const context = getAppContext();

  const {
    // The HTML body (preferred) and the plain-text body (fallback when there is
    // no HTML alternative). Exactly one is rendered - HTML wins when non-empty.
    html = '',
    text = '',
    // First-open states: the body is being fetched, or the fetch failed.
    loading = false,
    error = '',
    // Remote-image policy, computed by the parent. `remoteAllowed` widens the
    // CSP + rewrites images to the proxy; `remoteBlocked` (the body HAS
    // withheld remote content and it is not allowed) puts up the yellow bar.
    remoteAllowed = false,
    remoteBlocked = false,
    // The find/highlight term (the parent's combined find-bar + list-search
    // term). Every occurrence is <mark>ed in whichever body is on screen.
    term = '',
    // Message zoom (scales this body only, not the app).
    zoom = 1,
    // Force the preferred message font (`fontName`) onto the whole message,
    // overriding the face the sender chose (the reading pane's font toggle).
    // Off by default, so a message renders with its own fonts. Display-only -
    // the stored HTML a reply quotes is never touched.
    forceDefaultFont = false,
    // The preferred message font's family NAME (Settings -> Appearance; '' =
    // the system UI font). The base font of a message that sets none, and the
    // face `forceDefaultFont` forces. Sanitized + quoted by fontStack
    // (msgFont.ts).
    fontName = '',
    // Rebuilds the iframe when it changes (parent passes id + remoteAllowed, so
    // switching messages or allowing images gets a fresh frame, never a stale
    // one).
    frameKey = '',
    // OUT: reports how many find hits are in the body on screen, so the
    // parent's find bar can show the count without reaching into the frame.
    onmatches = (_count: number) => {},
    // The yellow bar's "Allow" was clicked - the parent runs its allow flow.
    onRequestAllowRemote = () => {},
  }: {
    html?: string;
    text?: string;
    loading?: boolean;
    error?: string;
    remoteAllowed?: boolean;
    remoteBlocked?: boolean;
    term?: string;
    zoom?: number;
    forceDefaultFont?: boolean;
    fontName?: string;
    frameKey?: string;
    onmatches?: (count: number) => void;
    onRequestAllowRemote?: () => void;
  } = $props();

  /**
   * Harden the body (parseMessageBody, messageHtml.ts: strip
   * <meta>/<link>/<base>, rewrite images to the proxy when allowed, neutralise
   * anchor targets, drop hover titles), point its oversized inline images at
   * their short URLs (inlineImages.ts), then auto-link bare URLs and inject the
   * find marks.
   */
  function prepareBody(
    bodyHtml: string,
    findFor: string,
    allowRemote: boolean,
    inline: InlineImageMap,
  ): { html: string; matches: number; bodyStyle: string; inlineSwapped: boolean } {
    const doc = parseMessageBody(bodyHtml, allowRemote);
    const inlineSwapped = swapInlineImages(doc, inline);
    // Turn bare URLs (a plain-text email converted to HTML, or a URL a sender
    // left unwrapped) into clickable anchors before the find pass runs.
    linkifyBareUrls(doc.body);
    const matches = markMatches(doc.body, findFor);
    // Carry the email's own <body> styling onto the frame's body. We emit only
    // doc.body.innerHTML (not the <body> element), so a background set on the
    // email's <body> - via bgcolor= or an inline style, which many HTML mails
    // do to paint a full-bleed dark canvas - would otherwise be dropped and the
    // message forced onto our default white. Extracted AFTER parseMessageBody
    // so a body background image is already pointed at the proxy.
    return {
      html: doc.head.innerHTML + doc.body.innerHTML,
      matches,
      bodyStyle: emailBodyStyle(doc.body),
      inlineSwapped,
    };
  }

  /**
   * Split a string into alternating plain / matching segments for the
   * highlighter. Case-insensitive and LITERAL - the query is compared with
   * indexOf, never compiled into a regex, so a term like "a.*b" or "(" matches
   * itself instead of blowing up. An empty term yields the whole string as one
   * plain segment (no match).
   */
  function findSegments(input: string, needleRaw: string): Array<{ text: string; hit: boolean }> {
    if (needleRaw === '') return [{ text: input, hit: false }];
    const hay = input.toLowerCase();
    const needle = needleRaw.toLowerCase();
    const out: Array<{ text: string; hit: boolean }> = [];
    let i = 0;
    for (;;) {
      const at = hay.indexOf(needle, i);
      if (at === -1) break;
      if (at > i) out.push({ text: input.slice(i, at), hit: false });
      out.push({ text: input.slice(at, at + needle.length), hit: true });
      i = at + needle.length;
    }
    if (out.length === 0) return [{ text: input, hit: false }];
    if (i < input.length) out.push({ text: input.slice(i), hit: false });
    return out;
  }

  /**
   * A plain-text body renders as tokens: plain text, a find hit, or a clickable
   * link (which may itself carry find hits). This is how the text body gets
   * auto-linking - the HTML body already has real <a> tags, but a text body is
   * just characters, so bare URLs are detected here.
   */
  type TextToken = { text: string; hit: boolean; href?: string };

  /**
   * Matches an http(s):// or a bare www. URL. Deliberately greedy up to the
   * first whitespace or angle/quote; the tail (a trailing sentence period, an
   * unbalanced closing bracket) is trimmed off afterwards by trimUrlTail.
   */
  const URL_RE = /(?:https?:\/\/|www\.)[^\s<>"']+/gi;

  /**
   * Strip characters off the end of a matched URL that almost always belong to
   * the surrounding text, not the URL: a sentence period/comma, or a closing
   * bracket that has no matching opener inside the URL (e.g. "(see
   * http://x.y/z)").
   */
  function trimUrlTail(url: string): string {
    let end = url.length;
    while (end > 0) {
      const c = url[end - 1];
      if ('.,;:!?"\''.includes(c)) {
        end--;
        continue;
      }
      if (c === ')' || c === ']' || c === '}') {
        const open = c === ')' ? '(' : c === ']' ? '[' : '{';
        const slice = url.slice(0, end);
        const opens = slice.split(open).length - 1;
        const closes = slice.split(c).length - 1;
        if (closes > opens) {
          end--;
          continue;
        }
      }
      break;
    }
    return url.slice(0, end);
  }

  /**
   * Split a plain-text body into link and non-link runs, applying the find
   * highlighter inside each run so a term still highlights within (or outside)
   * a detected link.
   */
  function linkTokens(input: string, needle: string): TextToken[] {
    const out: TextToken[] = [];
    const push = (chunk: string, href?: string) => {
      if (chunk === '') return;
      for (const seg of findSegments(chunk, needle)) {
        if (seg.text !== '') out.push({ text: seg.text, hit: seg.hit, href });
      }
    };
    let last = 0;
    URL_RE.lastIndex = 0;
    for (let m = URL_RE.exec(input); m; m = URL_RE.exec(input)) {
      const url = trimUrlTail(m[0]);
      if (url === '') {
        URL_RE.lastIndex = m.index + m[0].length;
        continue;
      }
      push(input.slice(last, m.index));
      // A bare www. URL needs a scheme to open in a browser.
      const href = /^https?:\/\//i.test(url) ? url : 'https://' + url;
      push(url, href);
      last = m.index + url.length;
      URL_RE.lastIndex = last;
    }
    push(input.slice(last));
    return out;
  }

  /**
   * Open a detected link in the OS browser rather than navigating the app's own
   * window (this body lives in the app document, not the sandboxed frame - a
   * bare anchor click would replace the whole app). The backend opens it with
   * the OS.
   */
  async function openTextLink(e: MouseEvent, href: string) {
    e.preventDefault();
    await invoke('open_url', { url: href });
  }

  /**
   * Wrap every occurrence of `term` in <mark class="jfind">, in place, and
   * return how many were wrapped. It walks TEXT NODES only, so a hit can never
   * span a tag boundary and the marks can never break the message's markup (the
   * matched text is re-inserted as text, never as HTML). Nodes whose text is
   * not on screen are skipped - marking inside a <style> would corrupt the
   * message's own CSS, which is the one way this could change how a message
   * looks.
   */
  function markMatches(root: HTMLElement, needle: string): number {
    if (needle === '') return 0;
    const skip = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|TITLE|IFRAME)$/;
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.parentElement && skip.test(n.parentElement.tagName)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    // Collected first: replacing a node while the walker is on it would move
    // the walker's position out from under it.
    const nodes: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    let count = 0;
    for (const node of nodes) {
      const segs = findSegments(node.data, needle);
      if (!segs.some((s) => s.hit)) continue;
      const doc = node.ownerDocument;
      const frag = doc.createDocumentFragment();
      for (const seg of segs) {
        if (seg.hit) {
          const mark = doc.createElement('mark');
          mark.className = 'jfind';
          mark.textContent = seg.text;
          frag.appendChild(mark);
          count++;
        } else if (seg.text !== '') {
          frag.appendChild(doc.createTextNode(seg.text));
        }
      }
      node.replaceWith(frag);
    }
    return count;
  }

  /**
   * Auto-link bare URLs in the HTML body's TEXT NODES: a bare URL an HTML
   * sender left unwrapped becomes a link. Text nodes only (so it can never
   * break the message's markup); a node already inside an <a> (or script/style/
   * etc.) is skipped, so existing links and code are left intact. Runs before
   * markMatches, so the find highlighter still marks inside a linked URL. The
   * resulting anchors navigate the frame and the main process opens them in the
   * OS browser, exactly like the sender's own links.
   */
  function linkifyBareUrls(root: HTMLElement): void {
    const doc = root.ownerDocument;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        (n as Text).parentElement?.closest('a, script, style, noscript, textarea, title')
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const nodes: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
    for (const node of nodes) {
      const input = node.data;
      URL_RE.lastIndex = 0;
      if (!URL_RE.test(input)) continue;
      const frag = doc.createDocumentFragment();
      let last = 0;
      URL_RE.lastIndex = 0;
      for (let m = URL_RE.exec(input); m; m = URL_RE.exec(input)) {
        const url = trimUrlTail(m[0]);
        if (url === '') {
          URL_RE.lastIndex = m.index + m[0].length;
          continue;
        }
        if (m.index > last) frag.appendChild(doc.createTextNode(input.slice(last, m.index)));
        const a = doc.createElement('a');
        a.setAttribute('href', /^https?:\/\//i.test(url) ? url : 'https://' + url);
        a.textContent = url;
        frag.appendChild(a);
        last = m.index + url.length;
        URL_RE.lastIndex = last;
      }
      if (last < input.length) frag.appendChild(doc.createTextNode(input.slice(last)));
      node.replaceWith(frag);
    }
  }

  /**
   * Wrap an HTML body into a self-contained document for the sandboxed <iframe
   * srcdoc>. Security is enforced at two independent levels, neither of which
   * is our own HTML sanitizing (which is bypassable):
   *   1. The iframe's `sandbox=""` (see the markup) - an EMPTY sandbox is the
   *      most restrictive: the engine itself refuses to run any script, inline
   *      handler, javascript: URL, form submit or plugin, and gives the frame a
   *      unique opaque origin. No message content can bypass this. (Keep it
   *      empty - Ctrl+wheel, Ctrl+F, the link hover and the image menu are
   *      caught by the app's main process, so the frame needs nothing from us.)
   *   2. This CSP, as a second, independent layer: no scripts of any kind, and
   *      no remote content unless allowed - `img-src data:` blocks tracking
   *      pixels; for an allowed sender the switch is the app's own origin, and
   *      prepareBody rewrites remote image URLs to its image proxy (fetched
   *      server-side by imgproxy.ts). The frame is NEVER widened to `https:`,
   *      so it still cannot reach an arbitrary host itself. `style-src
   *      'unsafe-inline'` is safe with scripts fully blocked (CSS cannot
   *      execute code) and is needed because mail relies on inline styles.
   *
   * Link handling: a clicked link navigates the frame, which the main process
   * (electron/email-client.cjs, will-frame-navigate) intercepts - it opens the
   * URL in the OS browser and cancels the in-app navigation. On hover the
   * link's URL shows in the reading pane's status bar (app://link-hover, from
   * the main process), not in here.
   *
   * Returns the document AND its find-hit count: the marks are counted where
   * they are inserted, so the find bar's number can never disagree with the
   * frame.
   */
  function htmlDocument(
    bodyHtml: string,
    allowRemote: boolean,
    findFor: string,
    forceFont: boolean,
    fontName: string,
    inline: InlineImageMap,
  ): { html: string; matches: number } {
    // The preferred font's CSS stack (fontStack keeps a typed name inert).
    const family = fontStack(fontName);
    const {
      html: safe,
      matches,
      bodyStyle,
      inlineSwapped,
    } = prepareBody(bodyHtml, findFor, allowRemote, inline);
    const csp = messageCsp(allowRemote, inlineSwapped);
    // The email's own <body> styling wins over our defaults below (emitted
    // after the base `body` rule, so a dark-canvas mail keeps its background
    // instead of our #ffffff). Empty for the common plain-body mail.
    const emailBody = bodyStyle === '' ? '' : `\n  body { ${bodyStyle}; }`;
    // The reading pane's font toggle. When on, force the preferred message font
    // (Settings -> Appearance, `family` above) onto the whole message,
    // overriding the face the sender chose (e.g. Times New Roman) via an inline
    // style, a <font face> or their own <style>. DISPLAY ONLY: this rule lives
    // in the frame's srcdoc, never in the stored HTML, so a reply that quotes
    // the message keeps the original font. `!important` beats the sender's
    // normal-priority styles regardless of their specificity; monospace
    // elements are re-exempted so code/<pre> still reads as code. Empty when
    // the toggle is off, so a message shows as-is.
    const fontOverride = forceFont
      ? `
  body, body * {
    font-family: ${family} !important;
  }
  pre, pre *, code, code *, kbd, kbd *, samp, samp *, tt, tt * {
    font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace !important;
  }`
      : '';
    return {
      matches,
      html: `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  html, body { margin: 0; padding: 2px 4px; }
  body {
    font-family: ${family};
    font-size: 0.85rem;
    line-height: 1.6;
    color: #1a1a1a;
    background: #ffffff;
    /* break-word, NOT anywhere: the "anywhere" value counts per-character break
       points toward min-content sizing, which collapses shrink-to-fit table
       cells in table-based emails (receipts, invoices) so a cell's text wraps one
       glyph per line. break-word still breaks long unbreakable strings (URLs) to
       stop horizontal overflow, but leaves intrinsic table-cell widths intact. */
    overflow-wrap: break-word;
  }${emailBody}${fontOverride}
  img { max-width: 100%; height: auto; }
  /* Scrollbar: the same shape as the app's (src/styles/app.scss) but toned for this
     light document. Hardcoded because this is a separate document and cannot
     see the app's CSS variables - keep the size in step with --scrollbar-size. */
  ::-webkit-scrollbar { width: 13px; height: 13px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background-color: #c2c7d0;
    background-clip: padding-box;
    border: 3px solid transparent;
    border-radius: 9999px;
    min-height: 56px;
    min-width: 56px;
  }
  ::-webkit-scrollbar-thumb:hover { background-color: #9aa1ad; }
  ::-webkit-scrollbar-button { display: none; }
  /* Links stay underlined. Their URL shows on hover in the reading pane's
     status bar (app://link-hover), not in a popup at the link. */
  a[href] { text-decoration: underline; }
  /* Find-in-message hits (markMatches injected these into the body's text
     nodes). !important because the message's own CSS is written into the body,
     i.e. AFTER this block, and an equally specific rule of its own would
     otherwise repaint the highlight away. Keep the colours in step with the
     .read-body mark.jfind rule below - the plain-text body is highlighted there,
     in the app's own document. */
  mark.jfind {
    background: #ffe14d !important;
    color: #16161a !important;
    border-radius: 2px;
  }
</style>
</head>
<body>${safe}</body>
</html>`,
    };
  }

  /**
   * The body's oversized inline images (none for nearly every message): each
   * is registered with the backend and shown under a short URL, so a
   * right-click on it still gets the image menu (inlineImages.ts).
   */
  const bigInline = $derived(oversizedInlineImages(html));
  /**
   * The registration of `bigInline`: which sources it was for (the very array,
   * so a newer body never takes an older body's result) and their short URLs.
   */
  let inlineReady = $state.raw<{ sources: string[]; map: InlineImageMap } | null>(null);
  $effect(() => {
    const sources = bigInline;
    if (sources.length === 0) return;
    let stale = false;
    void registerInlineImages(sources).then((map) => {
      if (!stale) inlineReady = { sources, map };
    });
    return () => {
      stale = true;
    };
  });
  /**
   * The short URLs to show, or null while the body's oversized images are
   * still being registered (the frame waits for them rather than loading the
   * huge document twice).
   */
  const inlineMap = $derived.by((): InlineImageMap | null => {
    if (bigInline.length === 0) return new Map();
    return inlineReady?.sources === bigInline ? inlineReady.map : null;
  });

  /**
   * The document the frame shows, rebuilt when the body, the remote-image
   * permission, the highlighted term or the font settings change - and the hit
   * count that came with it; null while the body's oversized inline images are
   * registered. The plain-text body is split for the highlighter (one plain
   * segment when there is no term).
   */
  const frameDoc = $derived(
    inlineMap === null
      ? null
      : htmlDocument(html, remoteAllowed, term, forceDefaultFont, fontName, inlineMap),
  );
  const textTokens = $derived(linkTokens(text, term));

  // Report the hit count back out through `onmatches`: the count in
  // whichever body is on screen (the HTML one when present, else the text one),
  // so the parent's find bar never disagrees with what is highlighted.
  $effect(() => {
    onmatches(
      html.trim() !== '' ? (frameDoc?.matches ?? 0) : textTokens.filter((s) => s.hit).length,
    );
  });
</script>

{#if loading}
  <!-- First open of this message: its body is being fetched from the server
       (the sync only stored headers). Later opens are local. -->
  <p class="read-placeholder">
    {context.t(
      'Downloading the message…',
      'Téléchargement du message…',
      'Nachricht wird heruntergeladen…',
      'Descargando el mensaje…',
      'メッセージをダウンロードしています…',
    )}
  </p>
{:else if error}
  <p class="read-placeholder read-error">
    {context.t(
      `Could not download this message: ${error}`,
      `Impossible de télécharger ce message : ${error}`,
      `Diese Nachricht konnte nicht heruntergeladen werden: ${error}`,
      `No se pudo descargar este mensaje: ${error}`,
      `このメッセージをダウンロードできませんでした：${error}`,
    )}
  </p>
{:else if html.trim()}
  <!-- HTML body. `sandbox=""` (EMPTY = every restriction on, crucially NO
       allow-scripts) is the engine-level block on scripts / inline handlers /
       plugins; the srcdoc document adds a strict CSP on top (see htmlDocument).
       Keyed on `frameKey` so switching messages rebuilds the frame rather than
       reusing a stale one. -->
  <div class="read-html-wrap">
    {#if remoteBlocked}
      <!-- Remote images were withheld. "Allow" is handed back to the parent,
           which owns the policy (per-sender for mail, its own for feeds). -->
      <div class="remote-bar">
        <span class="remote-text"
          >{context.t(
            'Images in this message were not displayed, to protect your privacy.',
            "Les images de ce message n'ont pas été affichées, pour protéger votre vie privée.",
            'Bilder in dieser Nachricht wurden zum Schutz deiner Privatsphäre nicht angezeigt.',
            'Las imágenes de este mensaje no se mostraron, para proteger tu privacidad.',
            'プライバシー保護のため、このメッセージの画像は表示されていません。',
          )}</span
        >
        <button class="remote-allow" onclick={onRequestAllowRemote}
          >{context.t('Allow', 'Autoriser', 'Erlauben', 'Permitir', '許可')}</button
        >
      </div>
    {/if}
    <div class="read-frame">
      {#key frameKey}
        <!-- `--z` is the message zoom: the frame is laid out at 1/z of the pane
             and drawn back up by the same factor, so it still fills the pane
             exactly and the message scales as a whole (its own scrollbar
             included) with no reload. trackFrameHover records the pointer
             over it: a Ctrl+wheel over the frame arrives from the main
             process with no position (app://ctrl-wheel, frameHover.ts). -->
        {#if frameDoc}
          <iframe
            class="read-html"
            style="--z: {zoom}"
            title={context.t(
              'Message content',
              'Contenu du message',
              'Nachrichteninhalt',
              'Contenido del mensaje',
              'メッセージの内容',
            )}
            sandbox=""
            referrerpolicy="no-referrer"
            srcdoc={frameDoc.html}
            use:trackFrameHover
          ></iframe>
        {/if}
      {/key}
    </div>
  </div>
{:else}
  <!-- Plain-text body, split into tokens (plain / find-hit / detected link).
       Bare URLs are auto-linked and open in the OS browser (rel="external":
       never an app route, so no resolve() and no client router).
       Written on one line on purpose: this is a <pre>, so a newline between the
       tags would land in the message. -->
  <!-- prettier-ignore -->
  <pre class="read-body" style="--z: {zoom}">{#each textTokens as tok, i (i)}{#if tok.href}<a class="jlink" href={tok.href} rel="external noreferrer" onclick={(e) => openTextLink(e, tok.href ?? '')}>{#if tok.hit}<mark class="jfind">{tok.text}</mark>{:else}{tok.text}{/if}</a>{:else if tok.hit}<mark class="jfind">{tok.text}</mark>{:else}{tok.text}{/if}{/each}</pre>
{/if}

<style lang="scss">
  .read-placeholder {
    margin: 0;
    padding: 12px;
    font-size: 0.85rem;
    color: var(--color-text-muted);
  }

  .read-error {
    color: var(--color-error);
    overflow-wrap: anywhere;
  }

  // Plain-text message body (shown when a message has no HTML alternative).
  .read-body {
    --z: 1;
    margin: 0;
    // Same inset as the HTML frame's document (see htmlDocument), so a text and
    // an HTML message start at the same place.
    padding: 2px 4px;
    // Message zoom. `zoom` (not a transform) because this one lives in the
    // app's own document: it stays in normal flow, so the pane's scrollbar
    // still measures it correctly at any scale.
    zoom: var(--z);
    font-family: inherit;
    font-size: 0.85rem;
    line-height: 1.6;
    white-space: pre-wrap;
    color: var(--color-text);
  }

  // Auto-detected links in the plain-text body (see linkTokens).
  // Blue + underlined like the HTML frame's default anchors, so a text and an
  // HTML message look the same. They open in the OS browser (openTextLink),
  // never navigating the app.
  .read-body a.jlink {
    color: var(--color-link);
    text-decoration: underline;
    cursor: pointer;
    // A long URL must wrap inside the <pre> rather than force a horizontal
    // scrollbar on the whole body.
    overflow-wrap: anywhere;
  }

  // Find-in-message hits in the plain-text body. The HTML body is a separate
  // document and carries its own copy of this rule (see htmlDocument) - keep
  // the two colours in step.
  .read-body mark.jfind {
    background: #ffe14d;
    color: #16161a;
    border-radius: 2px;
  }

  // The frame plus, above it, the blocked-remote-content bar. A column so the
  // bar takes its own height and the frame gets the rest (a `height: 100%`
  // frame would overflow by the bar's height).
  .read-html-wrap {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }

  // The frame's own box (the {#key} needs a stable parent in the column flow).
  .read-frame {
    position: relative;
    flex: 1;
    min-height: 0;
  }

  // Message zoom (`--z`, set inline): the frame is sized at 1/z and scaled back
  // up by z from its top-left corner, which leaves it covering the pane exactly
  // while its content is drawn z times bigger. A transform rather than the
  // `zoom` property because how `zoom` resolves a percentage size differs
  // between engines - here the geometry is arithmetic we control.
  .read-html {
    --z: 1;
    display: block;
    position: absolute;
    top: 0;
    left: 0;
    width: calc(100% / var(--z));
    height: calc(100% / var(--z));
    transform: scale(var(--z));
    transform-origin: 0 0;
    border: 0;
    background: #ffffff;
  }

  // "Images were blocked" bar - the yellow notice above the message body, with
  // the button that allows this sender. Opaque light yellow with DARK text, and
  // hardcoded rather than themed: this bar sits directly on the white message
  // frame, so it belongs to that light strip, not to the app chrome.
  .remote-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    background: #fdf3d0;
    border-bottom: 1px solid #d9b34a;
    color: #5a4100;
    font-size: 0.78rem;
    line-height: 1.4;
  }

  .remote-text {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .remote-allow {
    flex: none;
    padding: 3px 12px;
    border: 1px solid #b8912f;
    border-radius: 4px;
    background: #fff9e6;
    color: #5a4100;
    font: inherit;
    font-weight: 600;
    cursor: pointer;

    &:hover {
      background: #f6e6b0;
    }
  }
</style>
