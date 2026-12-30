// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// mailLabels.ts - display names shared by several screens (the folder tree, the
// list title, the "Move to" menu, the "Delete all" confirmation) and by the
// backend's messages, in the interface language. Any context with `t(en, fr,
// de, es, ja)` works: the page's or the server's.
//==============================================================================

import type { Translator } from './translator';

/**
 * The folder pane's roles, in tree order.
 */
export const ROLES = ['inbox', 'sent', 'drafts', 'backup', 'spam', 'trash'] as const;
export type Role = (typeof ROLES)[number];

/**
 * A folder role's name.
 */
export function roleLabel(context: Translator, role: string): string {
  switch (role) {
    case 'inbox':
      return context.t(
        'Inbox',
        'Boîte de réception',
        'Posteingang',
        'Bandeja de entrada',
        '受信トレイ',
      );
    case 'sent':
      return context.t('Sent', 'Envoyés', 'Gesendet', 'Enviados', '送信済み');
    case 'drafts':
      return context.t('Drafts', 'Brouillons', 'Entwürfe', 'Borradores', '下書き');
    case 'backup':
      return context.t('Backup', 'Archives', 'Archiv', 'Archivo', 'アーカイブ');
    case 'spam':
      return context.t('Spam', 'Pourriels', 'Spam', 'Spam', '迷惑メール');
    case 'trash':
      return context.t('Trash', 'Corbeille', 'Papierkorb', 'Papelera', 'ごみ箱');
    default:
      return role;
  }
}

/**
 * "+ N aliases" for an account with more than one send-from address ('' for
 * none).
 */
export function aliasSummary(context: Translator, identityCount: number): string {
  const extra = Math.max(0, identityCount - 1);
  if (extra < 1) return '';
  return extra === 1
    ? context.t('+ 1 alias', '+ 1 alias', '+ 1 Alias', '+ 1 alias', '+ エイリアス1件')
    : context.t(
        `+ ${extra} aliases`,
        `+ ${extra} alias`,
        `+ ${extra} Aliasse`,
        `+ ${extra} alias`,
        `+ エイリアス${extra}件`,
      );
}

/**
 * The label shown for an account in the folder tree: its IMAP username, with
 * the display name as a fallback for the (unlikely) empty-username case.
 */
export function accountLabel(a: { name: string; username: string }): string {
  return a.username?.trim() || a.name;
}
