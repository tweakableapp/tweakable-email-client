// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// senderChoice.svelte.ts - the "which grain?" choice behind the sender rules of
// the main screen: allow remote images, "Not spam" (trust) and "Block sender".
// The user picks the grain - the exact address, or the sender's domain - and we
// never guess it. The choices come from the backend's `sender_scopes` (address
// / sending domain / registrable domain + a freemail flag) and are shown by
// RemoteImagesModal.
//==============================================================================

import type { Context } from '$lib/common/context.svelte';
import { invoke } from './backend';

export type SenderScopes = {
  address: string;
  sendingDomain: string;
  registrableDomain: string;
  isFreemail: boolean;
};

export type ScopeOption = { key: string; primary: string; desc: string };

/**
 * The choices offered for a sender: always "this sender" (the exact address),
 * and - unless the sender is on a shared mailbox provider (Gmail etc.), where a
 * domain-wide rule would cover unrelated people - the sending domain and the
 * registrable domain, deduped. `key` is what gets stored; `primary` / `desc`
 * label the row in the chooser.
 */
export function scopeOptions(
  context: Context,
  address: string,
  scopes: SenderScopes | null,
): ScopeOption[] {
  const opts: ScopeOption[] = [];
  if (address) {
    opts.push({
      key: address,
      primary: address,
      desc: context.t(
        'Only this exact address',
        'Seulement cette adresse exacte',
        'Nur genau diese Adresse',
        'Solo esta dirección exacta',
        'このアドレスのみ',
      ),
    });
  }
  if (scopes && !scopes.isFreemail) {
    const domains = [scopes.sendingDomain];
    if (scopes.registrableDomain && scopes.registrableDomain !== scopes.sendingDomain) {
      domains.push(scopes.registrableDomain);
    }
    for (const d of domains) {
      if (!d) continue;
      opts.push({
        key: d,
        primary: d,
        desc: context.t(
          'Any sender at this domain',
          'Tout expéditeur de ce domaine',
          'Jeder Absender dieser Domain',
          'Cualquier remitente de este dominio',
          'このドメインのすべての差出人',
        ),
      });
    }
  }
  return opts;
}

/**
 * One sender rule taken from a message ("Not spam", "Block sender"): `start`
 * fetches the sender's grains (on click, not preloaded - the actions are rare);
 * with a real domain choice the chooser opens (`open`), otherwise (freemail /
 * no domain) the address is applied outright.
 */
export class SenderChoice {
  open = $state(false);
  #scopes = $state<SenderScopes | null>(null);
  #email = $state('');
  #messageId: number | null = null;
  #context: Context;
  #apply: (key: string, messageId: number) => void;

  constructor(context: Context, apply: (key: string, messageId: number) => void) {
    this.#context = context;
    this.#apply = apply;
  }

  /**
   * The chooser's rows.
   */
  get options(): ScopeOption[] {
    return scopeOptions(this.#context, this.#scopes?.address || this.#email, this.#scopes);
  }

  async start(messageId: number, email: string) {
    this.#messageId = messageId;
    this.#email = email;
    this.#scopes = null;
    let scopes: SenderScopes | null = null;
    if (email) {
      scopes = (await invoke<SenderScopes>('sender_scopes', { email })) ?? null;
      // Superseded while loading (another click, on another message).
      if (this.#messageId !== messageId) return;
      this.#scopes = scopes;
    }
    const hasDomainChoice =
      !!scopes && !scopes.isFreemail && !!(scopes.sendingDomain || scopes.registrableDomain);
    if (!hasDomainChoice) {
      this.#apply(email || scopes?.address || '', messageId);
      return;
    }
    this.open = true;
  }

  /**
   * Close the chooser and forget the message (another message was opened); a
   * lookup still in flight is then dropped.
   */
  reset() {
    this.open = false;
    this.#scopes = null;
    this.#messageId = null;
  }

  /**
   * A row picked in the chooser.
   */
  choose(key: string) {
    this.open = false;
    if (this.#messageId !== null) this.#apply(key, this.#messageId);
  }
}
