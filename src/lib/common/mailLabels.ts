// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailLabels.ts - display names shared by several screens (the folder tree, the
// list title, the "Move to" menu, the "Delete all" confirmation) and by the
// backend's messages, in the interface language. Any context with `t(en, fr)`
// works: the page's or the server's.
//==============================================================================

type Context = { t(en: string, fr: string): string };

/**
 * The folder pane's roles, in tree order.
 */
export const ROLES = ['inbox', 'sent', 'drafts', 'backup', 'spam', 'trash'] as const;
export type Role = (typeof ROLES)[number];

/**
 * A folder role's name.
 */
export function roleLabel(context: Context, role: string): string {
  switch (role) {
    case 'inbox':
      return context.t('Inbox', 'Boîte de réception');
    case 'sent':
      return context.t('Sent', 'Envoyés');
    case 'drafts':
      return context.t('Drafts', 'Brouillons');
    case 'backup':
      return context.t('Backup', 'Archives');
    case 'spam':
      return context.t('Spam', 'Pourriels');
    case 'trash':
      return context.t('Trash', 'Corbeille');
    default:
      return role;
  }
}

/**
 * "+ N aliases" for an account with more than one send-from address ('' for
 * none).
 */
export function aliasSummary(context: Context, identityCount: number): string {
  const extra = Math.max(0, identityCount - 1);
  if (extra < 1) return '';
  return extra === 1
    ? context.t('+ 1 alias', '+ 1 alias')
    : context.t(`+ ${extra} aliases`, `+ ${extra} alias`);
}

/**
 * The label shown for an account in the folder tree: its IMAP username, with
 * the display name as a fallback for the (unlikely) empty-username case.
 */
export function accountLabel(a: { name: string; username: string }): string {
  return a.username?.trim() || a.name;
}
