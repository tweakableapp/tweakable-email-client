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
    title={context.t(
      'Set a master password',
      'Choisir un mot de passe principal',
      'Master-Passwort festlegen',
      'Establecer una contraseña maestra',
      'マスターパスワードを設定',
    )}
    layer="all"
    onclose={() => (vault.setupOpen = false)}
  >
    <p class="form-intro">
      {context.t(
        "Your account passwords are encrypted with this master password. You will be asked for it again if you restore your data on another machine. It cannot be recovered - if you forget it, you will have to re-enter each account's password.",
        "Les mots de passe de vos comptes sont chiffrés avec ce mot de passe principal. Il vous sera redemandé si vous restaurez vos données sur un autre ordinateur. Il ne peut pas être récupéré - si vous l'oubliez, vous devrez entrer de nouveau le mot de passe de chaque compte.",
        'Deine Kontopasswörter werden mit diesem Master-Passwort verschlüsselt. Du wirst erneut danach gefragt, wenn du deine Daten auf einem anderen Computer wiederherstellst. Es kann nicht wiederhergestellt werden - wenn du es vergisst, musst du das Passwort jedes Kontos neu eingeben.',
        'Las contraseñas de tus cuentas se cifran con esta contraseña maestra. Se te volverá a pedir si restauras tus datos en otro equipo. No se puede recuperar - si la olvidas, tendrás que volver a escribir la contraseña de cada cuenta.',
        'アカウントのパスワードは、このマスターパスワードで暗号化されます。データを別のコンピューターに復元するときに、もう一度入力を求められます。マスターパスワードを復旧する方法はありません：忘れた場合は、各アカウントのパスワードを入力し直す必要があります。',
      )}
    </p>
    <div class="field">
      <label for="master-pw1"
        >{context.t(
          'Master password',
          'Mot de passe principal',
          'Master-Passwort',
          'Contraseña maestra',
          'マスターパスワード',
        )}</label
      >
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
        >{context.t(
          'Confirm master password',
          'Confirmer le mot de passe principal',
          'Master-Passwort bestätigen',
          'Confirmar la contraseña maestra',
          'マスターパスワードの確認',
        )}</label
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
        {context.t(
          'Passwords do not match.',
          'Les mots de passe ne correspondent pas.',
          'Die Passwörter stimmen nicht überein.',
          'Las contraseñas no coinciden.',
          'パスワードが一致しません。',
        )}
      </p>
    {/if}
    {#if vault.setupError}
      <p class="form-error">{vault.setupError}</p>
    {/if}
    {#snippet footer()}
      <button
        class="button"
        disabled={!vault.canCreate || vault.setupBusy}
        onclick={() => void vault.submitSetup()}
        >{context.t('Create', 'Créer', 'Erstellen', 'Crear', '作成')}</button
      >
    {/snippet}
  </SettingsDialog>
{/if}

{#if vault.unlockOpen}
  <!-- Unlock dialog (restored DB / fresh machine), above every other layer.
       Backdrop does NOT close on click (only ✕ / Esc do). -->
  <SettingsDialog
    id="unlock-title"
    title={context.t(
      'Unlock your accounts',
      'Déverrouiller vos comptes',
      'Konten entsperren',
      'Desbloquear tus cuentas',
      'アカウントのロックを解除',
    )}
    layer="all"
    onclose={() => (vault.unlockOpen = false)}
  >
    <p class="form-intro">
      {context.t(
        'Enter your master password to unlock your saved account passwords.',
        'Entrez votre mot de passe principal pour déverrouiller les mots de passe enregistrés de vos comptes.',
        'Gib dein Master-Passwort ein, um deine gespeicherten Kontopasswörter zu entsperren.',
        'Escribe tu contraseña maestra para desbloquear las contraseñas guardadas de tus cuentas.',
        '保存されたアカウントのパスワードのロックを解除するには、マスターパスワードを入力してください。',
      )}
    </p>
    <div class="field">
      <label for="unlock-pw"
        >{context.t(
          'Master password',
          'Mot de passe principal',
          'Master-Passwort',
          'Contraseña maestra',
          'マスターパスワード',
        )}</label
      >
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
        onclick={() => void vault.submitUnlock()}
        >{context.t('Unlock', 'Déverrouiller', 'Entsperren', 'Desbloquear', 'ロック解除')}</button
      >
    {/snippet}
  </SettingsDialog>
{/if}
