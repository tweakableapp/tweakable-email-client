// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// composeText.ts - the line breaks of the compose editor (Squire), on the way
// in (paste, a quote) and on the way out (copy, cut, drag).
//
// Some HTML keeps its line breaks as plain newlines in the text, inside an
// element styled `white-space: pre` / `pre-wrap` / `pre-line` (what many
// programs put on the clipboard, and some messages). The browser shows each
// on its own line, but Squire:
//   - turns those newlines into spaces when the HTML comes in, so pasted lines
//     land on one line;
//   - skips any blank text when it builds a copy's plain text, so a newline
//     (or a space) standing alone between two lines vanishes: "Alex" and a
//     link on the next line copy as "Alexhttps://...".
// keepPreservedNewlines runs on every HTML coming in (ComposeEditor.svelte's
// sanitizeToDOMFragment) and makes those newlines real <br>s. htmlToPlainText
// is Squire's `toPlainText`: Squire's own rules, keeping the blank text.
// showNewLine makes Shift+Enter at the end of a line show its new line.
//==============================================================================

/**
 * The tags Squire treats as inline (squire-rte's inlineNodeNames): any other
 * element starts a new line.
 */
const INLINE_TAGS =
  /^(?:A(?:BBR|CRONYM)?|B(?:R|D[IO])?|C(?:ITE|ODE)|D(?:ATA|EL|FN)|EM|FONT|HR|I(?:FRAME|MG|NPUT|NS)?|KBD|Q|R(?:P|T|UBY)|S(?:AMP|MALL|PAN|TR(?:IKE|ONG)|U[BP])?|TIME|U|VAR|WBR)$/;

/**
 * The `white-space` values that show a newline in the text as a line break.
 */
const KEEPS_NEWLINES = new Set(['pre', 'pre-wrap', 'pre-line', 'break-spaces']);

/**
 * Elements whose text never reaches the copied plain text.
 */
const NO_TEXT = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'HEAD', 'TITLE']);

function isInlineTag(el: Element): boolean {
  return INLINE_TAGS.test(el.tagName);
}

/**
 * Whether an element shows the newlines of its text: a <pre> / <textarea>, or
 * an inline `white-space` style that keeps them.
 */
function keepsNewlines(el: Element): boolean {
  if (el.tagName === 'PRE' || el.tagName === 'TEXTAREA') return true;
  const ws = (el as HTMLElement).style?.whiteSpace ?? '';
  return KEEPS_NEWLINES.has(ws.trim().toLowerCase());
}

/**
 * Turns the newlines of the text inside a `white-space: pre*` style into <br>
 * elements, so Squire keeps them as line breaks instead of spaces. A real
 * <pre> is left alone: Squire keeps its text as typed.
 */
export function keepPreservedNewlines(root: Node): void {
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (/[\r\n]/.test(text.data) && styledToKeepNewlines(text)) texts.push(text);
  }
  for (const text of texts) {
    const parts = text.data.replace(/\r\n?/g, '\n').split('\n');
    const pieces = doc.createDocumentFragment();
    parts.forEach((part, i) => {
      if (i) pieces.appendChild(doc.createElement('br'));
      if (part) pieces.appendChild(doc.createTextNode(part));
    });
    text.replaceWith(pieces);
  }
}

/**
 * Whether a text node sits inside a `white-space: pre*` STYLE, not inside a
 * real <pre> / <textarea> (the nearest of the two decides).
 */
function styledToKeepNewlines(text: Text): boolean {
  for (let el = text.parentElement; el; el = el.parentElement) {
    if (el.tagName === 'PRE' || el.tagName === 'TEXTAREA') return false;
    if (keepsNewlines(el)) return true;
  }
  return false;
}

/**
 * Whether a <br> is the last thing its line shows: nothing with text, no other
 * <br> and no image after it before the end of its block. Such a <br> only
 * holds its line open (Squire ends lines with one): it adds no line.
 */
export function endsItsBlock(br: Element): boolean {
  let node: Node | null = br;
  while (node) {
    for (let next = node.nextSibling; next; next = next.nextSibling) {
      if (next.nodeType === Node.TEXT_NODE) {
        if (/\S/.test((next as Text).data)) return false;
      } else if (next.nodeType === Node.ELEMENT_NODE) {
        const el = next as Element;
        if (!isInlineTag(el)) return true;
        if (el.tagName === 'BR' || el.tagName === 'IMG') return false;
        if (/\S/.test(el.textContent ?? '') || el.querySelector('br, img')) return false;
      }
    }
    const parent: Element | null = node.parentElement;
    if (!parent || !isInlineTag(parent)) return true;
    node = parent;
  }
  return true;
}

/**
 * The plain text of copied editor HTML (Squire's `toPlainText`): Squire's own
 * rules - a new line at each block that follows text, one per <br> (but the
 * <br> that ends a line) - with the blank text kept: a newline inside a
 * `white-space: pre*` style or a <pre> is a line break, other blank text
 * between words one space.
 */
export function htmlToPlainText(html: string, doc: Document = document): string {
  const template = doc.createElement('template');
  template.innerHTML = html;
  let out = '';
  // Whether the current line has text yet.
  let lineHasText = false;

  const newline = () => {
    out = out.replace(/ +$/, '') + '\n';
    lineHasText = false;
  };

  const walk = (parent: Node, keep: boolean) => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = (node as Text).data.replace(/\u00a0/g, ' ');
        if (keep) {
          const lines = raw.replace(/\r\n?/g, '\n').split('\n');
          lines.forEach((line, i) => {
            if (i) newline();
            if (line) {
              out += line;
              lineHasText = true;
            }
          });
        } else {
          const text = raw.replace(/[ \t\n\r\f]+/g, ' ');
          if (/\S/.test(text)) {
            out += lineHasText ? text : text.replace(/^ /, '');
            lineHasText = true;
          } else if (lineHasText && !out.endsWith(' ')) {
            out += ' ';
          }
        }
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;
      if (NO_TEXT.has(el.tagName)) continue;
      if (el.tagName === 'BR') {
        // The <br> that ends a line with text adds nothing: the next block
        // starts the next line.
        if (!(lineHasText && endsItsBlock(el))) newline();
        continue;
      }
      if (!isInlineTag(el) && lineHasText) newline();
      walk(el, keep || keepsNewlines(el));
    }
  };

  walk(template.content, false);
  return out.replace(/ +$/gm, '');
}

/**
 * After Squire's Shift+Enter (a line break inside the line's block): when the
 * <br> it inserted ends its block, it shows nothing - it only holds the line
 * open - so the caret seems not to move until a second press. Adds the <br>
 * that makes the new line show, the caret on it.
 */
export function showNewLine(editor: { getSelection(): Range; setSelection(r: Range): unknown }) {
  const range = editor.getSelection();
  if (!range.collapsed) return;
  const before = range.startContainer.childNodes[range.startOffset - 1];
  if (!before || before.nodeName !== 'BR' || !endsItsBlock(before as Element)) return;
  range.insertNode((before.ownerDocument ?? document).createElement('br'));
  range.collapse(true);
  editor.setSelection(range);
}
