// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// composeTitle.ts - the compose window's title-bar suffix. The titlebar lives
// in the root layout while the mode (new / reply / reply-all / forward) is only
// known to the /compose route once its prefill lands, so the two share this
// store (per window).
//==============================================================================

import { writable } from 'svelte/store';
import type { Context } from '$lib/common/context.svelte';

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward';

export const composeMode = writable<ComposeMode>('new');

/**
 * A prefill's `mode` as a ComposeMode (anything unknown = a plain new message).
 */
export function composeModeOf(mode: string | null | undefined): ComposeMode {
  return mode === 'reply' || mode === 'replyAll' || mode === 'forward' ? mode : 'new';
}

/**
 * The window title for a mode, in the interface language.
 */
export function composeTitle(context: Context, mode: ComposeMode): string {
  switch (mode) {
    case 'reply':
      return context.t('Reply', 'Répondre', 'Antworten', 'Responder', '返信');
    case 'replyAll':
      return context.t(
        'Reply to all',
        'Répondre à tous',
        'Allen antworten',
        'Responder a todos',
        '全員に返信',
      );
    case 'forward':
      return context.t('Forward', 'Transférer', 'Weiterleiten', 'Reenviar', '転送');
    default:
      return context.t(
        'New message',
        'Nouveau message',
        'Neue Nachricht',
        'Nuevo mensaje',
        '新規メッセージ',
      );
  }
}
