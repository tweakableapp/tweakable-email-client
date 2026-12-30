<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
EmptyFolderDialog.svelte - the confirmation before emptying a folder (the folder
menu's "Delete all"). Trash / Spam are a permanent expunge ("This cannot be
undone"); Sent instead MOVES its mail to Trash (recoverable), so the wording and
the confirm button differ by role. Never one accidental click: Esc (handled by
the page) / the backdrop / Cancel all back out. The message names the exact
folder (and account) about to be cleared. Confirming closes it at once: the
page empties the folder in the background (its op queue).
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import { roleLabel, type Role } from '$lib/common/mailLabels';

  const context = getAppContext();

  const {
    role,
    account,
    onconfirm,
    oncancel,
  }: {
    role: Role;
    /**
     * The account whose folder is emptied, or null = that folder of every
     * account.
     */
    account: string | null;
    onconfirm: () => void;
    oncancel: () => void;
  } = $props();

  const toTrash = $derived(role === 'sent');
  const folder = $derived(roleLabel(context, role));
</script>

<div
  class="confirm-backdrop"
  role="button"
  tabindex="-1"
  aria-label={context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}
  onclick={oncancel}
  onkeydown={() => {}}
></div>
<div class="confirm-box" role="dialog" aria-modal="true">
  <p class="confirm-msg">
    {#if account === null}
      {toTrash
        ? context.t(
            `Move every message in the ${folder} folder of all accounts to Trash?`,
            `Déplacer vers la Corbeille tous les messages du dossier ${folder} de tous les comptes?`,
            `Alle Nachrichten im Ordner „${folder}“ aller Konten in den Papierkorb verschieben?`,
            `¿Mover a la Papelera todos los mensajes de la carpeta ${folder} de todas las cuentas?`,
            `すべてのアカウントの${folder}フォルダーにあるすべてのメッセージをごみ箱に移動しますか？`,
          )
        : context.t(
            `Permanently delete every message in the ${folder} folder of all accounts? This cannot be undone.`,
            `Supprimer définitivement tous les messages du dossier ${folder} de tous les comptes? C'est irréversible.`,
            `Alle Nachrichten im Ordner „${folder}“ aller Konten endgültig löschen? Das kann nicht rückgängig gemacht werden.`,
            `¿Eliminar definitivamente todos los mensajes de la carpeta ${folder} de todas las cuentas? No se puede deshacer.`,
            `すべてのアカウントの${folder}フォルダーにあるすべてのメッセージを完全に削除しますか？この操作は元に戻せません。`,
          )}
    {:else}
      {toTrash
        ? context.t(
            `Move every message in ${account}'s ${folder} folder to Trash?`,
            `Déplacer vers la Corbeille tous les messages du dossier ${folder} de ${account}?`,
            `Alle Nachrichten im Ordner „${folder}“ des Kontos „${account}“ in den Papierkorb verschieben?`,
            `¿Mover a la Papelera todos los mensajes de la carpeta ${folder} de ${account}?`,
            `${account}の${folder}フォルダーにあるすべてのメッセージをごみ箱に移動しますか？`,
          )
        : context.t(
            `Permanently delete every message in ${account}'s ${folder} folder? This cannot be undone.`,
            `Supprimer définitivement tous les messages du dossier ${folder} de ${account}? C'est irréversible.`,
            `Alle Nachrichten im Ordner „${folder}“ des Kontos „${account}“ endgültig löschen? Das kann nicht rückgängig gemacht werden.`,
            `¿Eliminar definitivamente todos los mensajes de la carpeta ${folder} de ${account}? No se puede deshacer.`,
            `${account}の${folder}フォルダーにあるすべてのメッセージを完全に削除しますか？この操作は元に戻せません。`,
          )}
    {/if}
  </p>
  <div class="confirm-actions">
    <button class="confirm-cancel" onclick={oncancel}
      >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button
    >
    <button class="confirm-delete" onclick={onconfirm}>
      {toTrash
        ? context.t(
            'Move to Trash',
            'Déplacer vers la Corbeille',
            'In den Papierkorb verschieben',
            'Mover a la Papelera',
            'ごみ箱に移動',
          )
        : context.t('Delete all', 'Tout supprimer', 'Alle löschen', 'Eliminar todo', 'すべて削除')}
    </button>
  </div>
</div>

<style lang="scss">
  // Confirmation dialog for "Delete all" (Trash / Spam / Sent). A dimming
  // backdrop with a small centered box - emptying a folder warrants a
  // deliberate second step, unlike the row menu's one-click actions.
  .confirm-backdrop {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    z-index: 130;
    background: rgba(0, 0, 0, 0.5);
  }

  .confirm-box {
    position: fixed;
    z-index: 131;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: min(360px, calc(100vw - 48px));
    display: flex;
    flex-direction: column;
    gap: 16px;
    padding: 20px;
    background: var(--color-surface);
    border: 1px solid var(--color-border-strong);
    border-radius: 8px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
  }

  .confirm-msg {
    margin: 0;
    font-size: 0.9rem;
    line-height: 1.45;
    color: var(--color-text);
    overflow-wrap: anywhere;
  }

  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;

    button {
      padding: 0.4rem 0.9rem;
      border-radius: 6px;
      font-size: 0.85rem;
      cursor: pointer;
    }

    .confirm-cancel {
      background: transparent;
      border: 1px solid var(--color-border-strong);
      color: var(--color-text);

      &:hover {
        background: var(--color-hover);
      }
    }

    // The real destructive action: filled red, like the account-delete confirm.
    .confirm-delete {
      background: var(--color-error);
      border: 1px solid var(--color-error);
      color: var(--color-on-error);

      &:hover {
        background: var(--color-error-dark);
        border-color: var(--color-error-dark);
        color: var(--color-on-error);
      }
    }
  }
</style>
