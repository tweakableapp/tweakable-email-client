// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// format.ts - values written the interface language's way, the same on every
// screen and in the backend's messages: a list of names or addresses, a file
// size.
//==============================================================================

import type { Translator } from './translator';

/**
 * A list joined the way each language writes it, for a label to put inline:
 * `comma` for English, French, German and Spanish (", "), `ja` for Japanese
 * (、 with no space).
 */
export function joinedList(items: readonly string[]): { comma: string; ja: string } {
  return { comma: items.join(', '), ja: items.join('、') };
}

/**
 * A list shown on its own (a header's To or Cc), joined the language's way.
 */
export function listText(tr: Translator, items: readonly string[]): string {
  const list = joinedList(items);
  return tr.t(`${list.comma}`, `${list.comma}`, `${list.comma}`, `${list.comma}`, `${list.ja}`);
}

/**
 * A file size: bytes, else KB or MB with one decimal below 10 ("2.5 MB", "34
 * KB"), the decimal comma of French, German and Spanish, the "o" (octet) of
 * French.
 */
export function formatSize(tr: Translator, bytes: number): string {
  if (bytes < 1024)
    return tr.t(`${bytes} B`, `${bytes} o`, `${bytes} B`, `${bytes} B`, `${bytes} B`);
  const inKb = bytes < 1024 * 1024;
  const value = bytes / (inKb ? 1024 : 1024 * 1024);
  const n = value < 10 ? value.toFixed(1) : String(Math.round(value));
  const size = { point: n, comma: n.replace('.', ',') };
  return inKb
    ? tr.t(
        `${size.point} KB`,
        `${size.comma} Ko`,
        `${size.comma} KB`,
        `${size.comma} KB`,
        `${size.point} KB`,
      )
    : tr.t(
        `${size.point} MB`,
        `${size.comma} Mo`,
        `${size.comma} MB`,
        `${size.comma} MB`,
        `${size.point} MB`,
      );
}
