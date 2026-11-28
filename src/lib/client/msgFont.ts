// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// The message-body font preference (Settings -> Appearance -> "Message font").
//
// Two `settings` keys:
//   - MSG_FONT_AUTO_KEY ('1' / '0', default off): the feature switch. ON =
//     every HTML message opens with the preferred font forced, and - for a
//     message that sets a font of its own (htmlSetsFont) - the reading pane
//     shows a font toggle and the row menu a "Show original font" / "Favorite
//     font" item to flip that one message. OFF = neither, nothing forced, the
//     system font as the base.
//   - MSG_FONT_KEY (a font family name, default '' = the system UI font): the
//     font forced while the feature is on (also the base font then).
//
// The name is typed by the user and lands inside the message frame's CSS, so it
// is reduced to a safe charset (letters, digits, space, - _ .) and quoted -
// it can never close the rule or inject another one.
//
// The settings (AppSettings.svelte) announce a change with the MSG_FONT_EVENT
// window event; the main view (src/routes/+page.svelte) re-reads the two keys
// on it.
//==============================================================================

export const MSG_FONT_AUTO_KEY = 'msgFontAuto';
export const MSG_FONT_KEY = 'msgFont';
export const MSG_FONT_EVENT = 'settings:msg-font';

/**
 * Suggestions for the font input (a datalist - any installed family can be
 * typed). Common faces; one that is not installed falls back to the system
 * font.
 */
export const FONT_SUGGESTIONS = [
  'Verdana',
  'Arial',
  'Helvetica',
  'Tahoma',
  'Trebuchet MS',
  'Segoe UI',
  'Noto Sans',
  'DejaVu Sans',
  'Liberation Sans',
  'Open Sans',
  'Roboto',
  'Ubuntu',
  'Cantarell',
  'Georgia',
  'Times New Roman',
  'Noto Serif',
  'DejaVu Serif',
];

const SYSTEM_STACK = 'system-ui, -apple-system, sans-serif';

/**
 * A typed font name reduced to a safe charset, whitespace collapsed, capped.
 */
export function cleanFontName(name: string): string {
  return name
    .replace(/[^A-Za-z0-9 _.-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

/**
 * The CSS font-family stack for a preferred font name: the font first, then
 * the system UI font as the fallback. An empty name is just the system stack.
 */
export function fontStack(name: string): string {
  const clean = cleanFontName(name);
  return clean ? `'${clean}', ${SYSTEM_STACK}` : SYSTEM_STACK;
}

/**
 * Whether a message's HTML sets a font of its own - the only case where forcing
 * the preferred font changes anything (with the feature on, the frame's BASE
 * font is already the preferred one), so the font toggle + the row menu's "Show
 * original font" item show only then. Looks where a sender's font lives: a
 * `font-family` or `font:` shorthand in a style attribute or a <style> block,
 * and an old <font face>.
 * Text in the message body that merely talks about CSS is not a style, so it
 * does not count.
 */
const FONT_FACE_RE = /<font\b[^>]*\sface\s*=/i;
/**
 * The attribute's value is captured WITHOUT its quotes (group 1 or 2), so a
 * quoted font name inside it (`style="font-family: 'Arial'"`) reads like one in
 * a <style> block.
 */
const STYLE_ATTR_RE = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const STYLE_BLOCK_RE = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
/**
 * A font-family / font declaration naming something (not a bare inherit /
 * initial / unset / revert).
 * The value may start with a quoted family (`font-family: 'Helvetica Neue',
 * Arial`), so quotes are part of it.
 */
const FONT_DECL_RE =
  /(?:^|[;{\s])font(?:-family)?\s*:(?!\s*(?:inherit|initial|unset|revert)\s*(?:[;}!]|$))\s*[^;}]*[a-z]/i;

export function htmlSetsFont(html: string): boolean {
  if (!html) return false;
  if (FONT_FACE_RE.test(html)) return true;
  for (const m of html.matchAll(STYLE_ATTR_RE)) if (FONT_DECL_RE.test(m[1] ?? m[2])) return true;
  for (const m of html.matchAll(STYLE_BLOCK_RE)) if (FONT_DECL_RE.test(m[1])) return true;
  return false;
}
