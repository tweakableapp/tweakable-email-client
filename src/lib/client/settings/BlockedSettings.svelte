<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
BlockedSettings.svelte - Settings > Blocked senders: the addresses / domains
whose new Inbox mail is moved to Spam (the `blocked_senders` table), listed in
the pane with a quick "del" per row, and created / edited through a small dialog
(the "+" button, or double-click / right-click > Edit on a row).

Mounted while the section shows (it loads the list then). Its pane markup sits
in AppSettings' column, so the column's rules style it (AppSettings'
`.a-set-col` `:global` rules). `escape()` closes the topmost of its menu /
dialog (Settings calls it on Esc).
=============================================================================-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke } from '../backend';
  import { tip } from '../tooltip';
  import ContextMenu from '../ContextMenu.svelte';
  import SettingsDialog from '../SettingsDialog.svelte';
  import { focusIfEmpty, type Attempt } from './sectionKit';

  const context = getAppContext();

  const { attempt }: { attempt: Attempt } = $props();

  /**
   * An entry may be a bare domain (everyone at it), not just an address.
   */
  type BlockedSender = {
    id: number;
    email: string;
    displayName: string;
  };
  let blockedSenders = $state<BlockedSender[]>([]);
  let modalOpen = $state(false);
  /**
   * null = creating
   */
  let editing = $state<BlockedSender | null>(null);
  let newName = $state('');
  let newEmail = $state('');
  let confirmingDelete = $state(false);
  let ctxMenu = $state<{ x: number; y: number; blocked: BlockedSender } | null>(null);
  const canSave = $derived(!!newEmail.trim());

  async function load() {
    const list = (await invoke('blocked_senders_list')) as BlockedSender[] | undefined;
    if (list) blockedSenders = list;
  }

  function openNew() {
    editing = null;
    newName = '';
    newEmail = '';
    confirmingDelete = false;
    modalOpen = true;
  }

  function openEdit(b: BlockedSender) {
    editing = b;
    newName = b.displayName;
    newEmail = b.email;
    confirmingDelete = false;
    modalOpen = true;
  }

  function openCtxMenu(e: MouseEvent, blocked: BlockedSender) {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY, blocked };
  }

  async function save() {
    if (!canSave) return;
    const input = { email: newEmail.trim(), displayName: newName.trim() };
    if (editing) {
      const id = editing.id;
      const r = await attempt<BlockedSender>('blocked_sender_update', { id, input });
      if (!r.ok) return;
      blockedSenders = blockedSenders.map((b) => (b.id === id ? r.value : b));
    } else {
      const r = await attempt<BlockedSender>('blocked_sender_create', { input });
      if (!r.ok) return;
      // A key already listed comes back as that same row (renamed): replace,
      // never duplicate.
      blockedSenders = [...blockedSenders.filter((b) => b.id !== r.value.id), r.value];
    }
    modalOpen = false;
  }

  async function remove() {
    if (!editing) return;
    const id = editing.id;
    if (!(await attempt('blocked_sender_delete', { id })).ok) return;
    blockedSenders = blockedSenders.filter((b) => b.id !== id);
    modalOpen = false;
  }

  /**
   * The row's quick "del" button: remove immediately, no modal.
   */
  async function removeRow(b: BlockedSender) {
    if (!(await attempt('blocked_sender_delete', { id: b.id })).ok) return;
    blockedSenders = blockedSenders.filter((x) => x.id !== b.id);
  }

  function onEnterSave(e: KeyboardEvent) {
    if (e.key === 'Enter') void save();
  }

  /**
   * Esc: the menu first, then the dialog. True when something closed.
   */
  export function escape(): boolean {
    if (ctxMenu) ctxMenu = null;
    else if (modalOpen) modalOpen = false;
    else return false;
    return true;
  }

  onMount(() => void load());
</script>

<div class="a-set-head">
  <h2>
    {context.t(
      'Always moved to spam',
      'Toujours déplacés vers les pourriels',
      'Immer in den Spam-Ordner verschoben',
      'Siempre movidos a Spam',
      '常に迷惑メールに移動',
    )}
  </h2>
  <button class="pane-add" type="button" onclick={openNew}
    >{context.t(
      '+ Add blocked sender',
      '+ Ajouter un expéditeur bloqué',
      '+ Blockierten Absender hinzufügen',
      '+ Añadir remitente bloqueado',
      '+ ブロックする差出人を追加',
    )}</button
  >
</div>
<p class="a-help">
  {context.t(
    'New mail from these addresses or domains is automatically moved to spam (and marked read). Add a bare domain to block everyone at it.',
    "Le nouveau courrier de ces adresses ou domaines est automatiquement déplacé vers les pourriels (et marqué comme lu). Ajoutez un domaine seul pour bloquer tous ceux qui l'utilisent.",
    'Neue E-Mails von diesen Adressen oder Domains werden automatisch in den Spam-Ordner verschoben (und als gelesen markiert). Gib nur die Domain ohne „name@“ an, um alle Absender dieser Domain zu blockieren.',
    'El correo nuevo de estas direcciones o dominios se mueve automáticamente a Spam (y se marca como leído). Añade solo un dominio para bloquear a todos los de ese dominio.',
    'これらのアドレスやドメインからの新着メールは、自動的に迷惑メールに移動されます（既読にもなります）。ドメインだけを追加すると、そのドメインのすべての差出人をブロックします。',
  )}
</p>
<div class="a-field">
  {#if blockedSenders.length === 0}
    <p class="a-empty">
      {context.t(
        'No blocked senders yet.',
        "Aucun expéditeur bloqué pour l'instant.",
        'Noch keine blockierten Absender.',
        'Aún no hay remitentes bloqueados.',
        'ブロックした差出人はまだいません。',
      )}
    </p>
  {:else}
    <ul class="account-list">
      {#each blockedSenders as b (b.id)}
        <li ondblclick={() => openEdit(b)} oncontextmenu={(e) => openCtxMenu(e, b)}>
          <span class="acct-name">{b.displayName.trim() || b.email}</span>
          {#if b.displayName.trim()}
            <span class="acct-idents">{b.email}</span>
          {/if}
          <!-- An empty flex cell, so the del button sits at the row's right
               edge. -->
          <span class="contact-notes-cell"></span>
          <button
            class="row-del"
            type="button"
            onclick={(e) => {
              e.stopPropagation();
              void removeRow(b);
            }}
            use:tip={context.t('Remove', 'Retirer', 'Entfernen', 'Quitar', '削除')}
            aria-label={context.t('Remove', 'Retirer', 'Entfernen', 'Quitar', '削除')}
            >{context.t('del', 'retirer', 'entfernen', 'quitar', '削除')}</button
          >
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if modalOpen}
  <!-- New/edit blocked-sender dialog (same pattern as known addresses). An
       entry may be a bare domain, so the email field is plain text. -->
  <SettingsDialog
    id="blocked-title"
    title={editing
      ? context.t(
          'Edit blocked sender',
          "Modifier l'expéditeur bloqué",
          'Blockierten Absender bearbeiten',
          'Editar remitente bloqueado',
          'ブロックした差出人を編集',
        )
      : context.t(
          'New blocked sender',
          'Nouvel expéditeur bloqué',
          'Neuer blockierter Absender',
          'Nuevo remitente bloqueado',
          'ブロックする差出人の追加',
        )}
    onclose={() => (modalOpen = false)}
  >
    <div class="field">
      <label for="blocked-name"
        >{context.t(
          'Display name',
          'Nom affiché',
          'Anzeigename',
          'Nombre para mostrar',
          '表示名',
        )}</label
      >
      <input
        id="blocked-name"
        type="text"
        use:focusIfEmpty
        placeholder={context.t(
          'e.g. Spam Co.',
          'p. ex. Pourriel inc.',
          'z. B. Spam GmbH',
          'p. ej. Spam S.A.',
          '例：スパム株式会社',
        )}
        bind:value={newName}
        onkeydown={onEnterSave}
      />
    </div>
    <div class="field">
      <label for="blocked-email"
        >{context.t(
          'Address or domain',
          'Adresse ou domaine',
          'Adresse oder Domain',
          'Dirección o dominio',
          'アドレスまたはドメイン',
        )}</label
      >
      <input
        id="blocked-email"
        type="text"
        placeholder={context.t(
          'spammer@example.com or example.com',
          'pourriel@example.com ou example.com',
          'spammer@example.com oder example.com',
          'spammer@example.com o example.com',
          'spammer@example.comまたはexample.com',
        )}
        bind:value={newEmail}
        onkeydown={onEnterSave}
      />
    </div>
    {#snippet footer()}
      {#if editing && confirmingDelete}
        <span class="confirm-text"
          >{context.t(
            'Remove this address from the block list?',
            'Retirer cette adresse de la liste de blocage?',
            'Diese Adresse aus der Sperrliste entfernen?',
            '¿Quitar esta dirección de la lista de bloqueados?',
            'このアドレスをブロックリストから削除しますか？',
          )}</span
        >
        <button class="button btn-danger" onclick={() => void remove()}
          >{context.t('Remove', 'Retirer', 'Entfernen', 'Quitar', '削除')}</button
        >
        <button class="button btn-secondary" onclick={() => (confirmingDelete = false)}
          >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button
        >
      {:else}
        {#if editing}
          <button class="button btn-danger delete" onclick={() => (confirmingDelete = true)}
            >{context.t('Remove', 'Retirer', 'Entfernen', 'Quitar', '削除')}</button
          >
        {/if}
        <button class="button" disabled={!canSave} onclick={() => void save()}
          >{context.t('Save', 'Enregistrer', 'Speichern', 'Guardar', '保存')}</button
        >
      {/if}
    {/snippet}
  </SettingsDialog>
{/if}

{#if ctxMenu}
  <!-- Right-click menu on a blocked-sender row (same pattern as known
       addresses). -->
  <ContextMenu x={ctxMenu.x} y={ctxMenu.y} layer="settings" onclose={() => (ctxMenu = null)}>
    <button
      role="menuitem"
      onclick={() => {
        const m = ctxMenu;
        ctxMenu = null;
        if (m) openEdit(m.blocked);
      }}>{context.t('Edit', 'Modifier', 'Bearbeiten', 'Editar', '編集')}</button
    >
  </ContextMenu>
{/if}
