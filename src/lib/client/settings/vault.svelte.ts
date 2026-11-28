// SPDX-License-Identifier: LicenseRef-Tweakable
// Copyright (c) Tweakable - https://tweakable.app/license
//==============================================================================
// vault.svelte.ts - the credential vault as Settings sees it (see
// src/lib/server/vault/vault.ts).
// Account passwords are encrypted under a master password; the derived key is
// cached in the OS keyring (the main process's safeStorage) so launches unlock
// silently. Three states drive the UI:
//   none     - no master password set yet (the first account triggers the
//              setup)
//   locked   - the vault exists but the key isn't in memory (a restored DB / a
//              fresh machine)
//   unlocked - the key is in memory, everything works
// The two dialogs (VaultDialogs.svelte) read their fields from here.
//==============================================================================

import { invoke, invokeStrict, mailBridge } from '$lib/client/backend';

export type VaultStatus = 'unknown' | 'none' | 'locked' | 'unlocked';

export class Vault {
  status = $state<VaultStatus>('unknown');

  /**
   * The master-password setup dialog (the first account).
   */
  setupOpen = $state(false);
  pw1 = $state('');
  pw2 = $state('');
  setupError = $state('');
  setupBusy = $state(false);
  #afterSetup: (() => void) | null = null;

  /**
   * The unlock dialog (a restored DB / a fresh machine).
   */
  unlockOpen = $state(false);
  unlockPw = $state('');
  unlockError = $state('');
  unlockBusy = $state(false);

  get canCreate(): boolean {
    return !!this.pw1 && this.pw1 === this.pw2;
  }

  /**
   * Read the state; a locked vault (the key is not cached on this machine yet)
   * asks at once.
   */
  async load() {
    const s = await invoke<string>('vault_status');
    this.status = s === 'none' || s === 'locked' || s === 'unlocked' ? s : 'unlocked';
    if (this.status === 'locked') this.openUnlock();
  }

  /**
   * Run `then` with a usable vault (adding an account needs it to encrypt the
   * password): a first account sets the master password first, then continues;
   * a locked vault asks to unlock (the user then starts again).
   */
  require(then: () => void) {
    if (this.status === 'none') this.#openSetup(then);
    else if (this.status === 'locked') this.openUnlock();
    else then();
  }

  #openSetup(then: () => void) {
    this.pw1 = '';
    this.pw2 = '';
    this.setupError = '';
    this.#afterSetup = then;
    this.setupOpen = true;
  }

  async submitSetup() {
    if (!this.canCreate || this.setupBusy) return;
    this.setupBusy = true;
    this.setupError = '';
    try {
      await invokeStrict('vault_setup', { masterPassword: this.pw1 });
      this.status = 'unlocked';
      // The app's main process caches the key (OS keyring, safeStorage) so
      // later launches unlock silently.
      void mailBridge()?.cacheVaultKey?.();
      this.setupOpen = false;
      const then = this.#afterSetup;
      this.#afterSetup = null;
      then?.(); // continue into creating the first account
    } catch (e) {
      this.setupError = String(e);
    } finally {
      this.setupBusy = false;
    }
  }

  openUnlock() {
    this.unlockPw = '';
    this.unlockError = '';
    this.unlockOpen = true;
  }

  async submitUnlock() {
    if (!this.unlockPw || this.unlockBusy) return;
    this.unlockBusy = true;
    this.unlockError = '';
    try {
      await invokeStrict('vault_unlock', { masterPassword: this.unlockPw });
      this.status = 'unlocked';
      void mailBridge()?.cacheVaultKey?.();
      this.unlockOpen = false;
      this.unlockPw = '';
    } catch (e) {
      this.unlockError = String(e); // e.g. "incorrect master password"
    } finally {
      this.unlockBusy = false;
    }
  }

  /**
   * Esc: close an open vault dialog; false when none is open.
   */
  escape(): boolean {
    if (this.setupOpen) this.setupOpen = false;
    else if (this.unlockOpen) this.unlockOpen = false;
    else return false;
    return true;
  }
}
