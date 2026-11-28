<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
VaultDialogs.svelte - the credential vault's two dialogs (state + actions:
vault.svelte.ts): the first-run master-password setup and the unlock. Above
every other layer of Settings.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import SettingsDialog from '../SettingsDialog.svelte';
  import type { Vault } from './vault.svelte';

  const context = getAppContext();

  const { vault }: { vault: Vault } = $props();
</script>

{#if vault.setupOpen}
  <!-- First-run master-password setup, above every other layer.
       Backdrop does NOT close on click (only ✕ / Esc do). -->
  <SettingsDialog
    id="master-title"
    title={context.t('Set a master password', 'Choisir un mot de passe principal')}
    layer="all"
    onclose={() => (vault.setupOpen = false)}
  >
    <p class="form-intro">
      {context.t(
        "Your account passwords are encrypted with this master password. You will be asked for it again if you restore your data on another machine. It cannot be recovered - if you forget it, you will have to re-enter each account's password.",
        "Les mots de passe de vos comptes sont chiffrés avec ce mot de passe principal. Il vous sera redemandé si vous restaurez vos données sur un autre ordinateur. Il ne peut pas être récupéré - si vous l'oubliez, vous devrez entrer de nouveau le mot de passe de chaque compte.",
      )}
    </p>
    <div class="field">
      <label for="master-pw1">{context.t('Master password', 'Mot de passe principal')}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="master-pw1"
        type="password"
        autofocus
        bind:value={vault.pw1}
        onkeydown={(e) => {
          if (e.key === 'Enter') void vault.submitSetup();
        }}
      />
    </div>
    <div class="field">
      <label for="master-pw2"
        >{context.t('Confirm master password', 'Confirmer le mot de passe principal')}</label
      >
      <input
        id="master-pw2"
        type="password"
        bind:value={vault.pw2}
        onkeydown={(e) => {
          if (e.key === 'Enter') void vault.submitSetup();
        }}
      />
    </div>
    {#if vault.pw2 && vault.pw1 !== vault.pw2}
      <p class="form-error">
        {context.t('Passwords do not match.', 'Les mots de passe ne correspondent pas.')}
      </p>
    {/if}
    {#if vault.setupError}
      <p class="form-error">{vault.setupError}</p>
    {/if}
    {#snippet footer()}
      <button
        class="button"
        disabled={!vault.canCreate || vault.setupBusy}
        onclick={() => void vault.submitSetup()}>{context.t('Create', 'Créer')}</button
      >
    {/snippet}
  </SettingsDialog>
{/if}

{#if vault.unlockOpen}
  <!-- Unlock dialog (restored DB / fresh machine), above every other layer.
       Backdrop does NOT close on click (only ✕ / Esc do). -->
  <SettingsDialog
    id="unlock-title"
    title={context.t('Unlock your accounts', 'Déverrouiller vos comptes')}
    layer="all"
    onclose={() => (vault.unlockOpen = false)}
  >
    <p class="form-intro">
      {context.t(
        'Enter your master password to unlock your saved account passwords.',
        'Entrez votre mot de passe principal pour déverrouiller les mots de passe enregistrés de vos comptes.',
      )}
    </p>
    <div class="field">
      <label for="unlock-pw">{context.t('Master password', 'Mot de passe principal')}</label>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        id="unlock-pw"
        type="password"
        autofocus
        bind:value={vault.unlockPw}
        onkeydown={(e) => {
          if (e.key === 'Enter') void vault.submitUnlock();
        }}
      />
    </div>
    {#if vault.unlockError}
      <p class="form-error">{vault.unlockError}</p>
    {/if}
    {#snippet footer()}
      <button
        class="button"
        disabled={!vault.unlockPw || vault.unlockBusy}
        onclick={() => void vault.submitUnlock()}>{context.t('Unlock', 'Déverrouiller')}</button
      >
    {/snippet}
  </SettingsDialog>
{/if}
