// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// sectionKit.ts - the small pieces every list section of Settings shares
// (Accounts, Contacts, Known addresses, Blocked senders, Feeds -
// settings/*Settings.svelte).
//==============================================================================

/**
 * A command whose failure the user must hear about: ok=false (and the error
 * shown in Settings' ErrorModal) on failure. AppSettings owns it and hands it
 * to each section.
 */
export type Attempt = <T>(
  name: string,
  args?: Record<string, unknown>,
) => Promise<{ ok: true; value: T } | { ok: false }>;

/**
 * Case- and accent-insensitive comparison (é == e == E), so a list reads
 * alphabetically regardless of diacritics or capitalization. The sections own
 * their sort (applied on load, save and import), so it is authoritative over
 * the backend's ORDER BY.
 */
export const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

/**
 * Svelte action on a dialog's first input: it mounts each time the dialog
 * opens, and an empty value (i.e. creating) means the user's next act is typing
 * it - so focus it. (The `autofocus` attribute is unreliable on dynamically
 * inserted elements.)
 */
export function focusIfEmpty(el: HTMLInputElement) {
  if (!el.value.trim()) el.focus();
}
