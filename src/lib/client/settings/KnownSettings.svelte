<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
KnownSettings.svelte - Settings > Known addresses: the people the user has sent
mail to (the `known_addresses` table, built automatically on send), an implicit
trust signal: the sync moves their sender-authenticated (DMARC) mail out of
Spam. Listed in the pane most-recently-used first, with when each was last sent
to and a quick "del" per row; added / edited through a small dialog (the "+"
button, or double-click / right-click > Edit on a row).

Mounted while the section shows (it loads the list then). Its pane markup sits
in AppSettings' column, so the column's rules style it (AppSettings'
`.a-set-col` `:global` rules). `escape()` closes the topmost of its menu /
dialog (Settings calls it on Esc).
=============================================================================-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { formatDateIn } from '$lib/common/dateLocale';
  import { invoke } from '../backend';
  import { tip } from '../tooltip';
  import ContextMenu from '../ContextMenu.svelte';
  import SettingsDialog from '../SettingsDialog.svelte';
  import { focusIfEmpty, type Attempt } from './sectionKit';

  const context = getAppContext();

  const { attempt }: { attempt: Attempt } = $props();

  type KnownAddress = {
    id: number;
    email: string;
    displayName: string;
    lastSent: number;
  };
  let knownAddresses = $state<KnownAddress[]>([]);
  let modalOpen = $state(false);
  /**
   * null = creating
   */
  let editing = $state<KnownAddress | null>(null);
  let newName = $state('');
  let newEmail = $state('');
  let confirmingDelete = $state(false);
  let ctxMenu = $state<{ x: number; y: number; ka: KnownAddress } | null>(null);
  const canSave = $derived(!!newEmail.trim());

  /**
   * The backend already orders them most-recently-used first.
   */
  async function load() {
    const list = (await invoke('known_addresses_list')) as KnownAddress[] | undefined;
    if (list) knownAddresses = list;
  }

  function openNew() {
    editing = null;
    newName = '';
    newEmail = '';
    confirmingDelete = false;
    modalOpen = true;
  }

  function openEdit(ka: KnownAddress) {
    editing = ka;
    newName = ka.displayName;
    newEmail = ka.email;
    confirmingDelete = false;
    modalOpen = true;
  }

  function openCtxMenu(e: MouseEvent, ka: KnownAddress) {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY, ka };
  }

  async function save() {
    if (!canSave) return;
    const input = { email: newEmail.trim(), displayName: newName.trim() };
    if (editing) {
      const id = editing.id;
      const r = await attempt<KnownAddress>('known_address_update', { id, input });
      if (!r.ok) return;
      knownAddresses = knownAddresses.map((k) => (k.id === id ? r.value : k));
    } else {
      const r = await attempt<KnownAddress>('known_address_create', { input });
      if (!r.ok) return;
      // An address already listed comes back as that same row (renamed):
      // replace, never duplicate.
      knownAddresses = [r.value, ...knownAddresses.filter((k) => k.id !== r.value.id)];
    }
    modalOpen = false;
  }

  async function remove() {
    if (!editing) return;
    const id = editing.id;
    if (!(await attempt('known_address_delete', { id })).ok) return;
    knownAddresses = knownAddresses.filter((k) => k.id !== id);
    modalOpen = false;
  }

  /**
   * The row's quick "del" button: remove immediately, no modal. A mis-click is
   * low-stakes here - the address re-appears the next time you mail them.
   */
  async function removeRow(ka: KnownAddress) {
    if (!(await attempt('known_address_delete', { id: ka.id })).ok) return;
    knownAddresses = knownAddresses.filter((k) => k.id !== ka.id);
  }

  function onEnterSave(e: KeyboardEvent) {
    if (e.key === 'Enter') void save();
  }

  /**
   * A known address's last-used cell: a date in the app's language, or a dash
   * when never sent (a hand-added entry).
   */
  function lastUsed(ts: number): string {
    return ts > 0 ? formatDateIn(context.getCurrentLang(), ts, { dateStyle: 'short' }) : '-';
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
      'People you have written to',
      'Les personnes à qui vous avez écrit',
      'Personen, denen du geschrieben hast',
      'Personas a las que has escrito',
      'メールを送った相手',
    )}
  </h2>
  <button class="pane-add" type="button" onclick={openNew}
    >{context.t(
      '+ Add address',
      '+ Ajouter une adresse',
      '+ Adresse hinzufügen',
      '+ Añadir dirección',
      '+ アドレスを追加',
    )}</button
  >
</div>
<p class="a-help">
  {context.t(
    'Built automatically from everyone you send mail to, and used to keep their replies out of spam. Remove any you do not want trusted.',
    'Construite automatiquement à partir de toutes les personnes à qui vous écrivez, et utilisée pour garder leurs réponses hors des pourriels. Retirez celles que vous ne voulez pas considérer fiables.',
    'Wird automatisch aus allen erstellt, denen du E-Mails sendest, und hält ihre Antworten aus dem Spam-Ordner heraus. Entferne alle, denen du nicht vertrauen möchtest.',
    'Se crea automáticamente con todas las personas a las que envías correo y sirve para mantener sus respuestas fuera de Spam. Quita las que no quieras considerar de confianza.',
    'メールを送ったすべての相手から自動的に作成され、その返信が迷惑メールにならないようにするために使われます。信頼したくないアドレスは削除してください。',
  )}
</p>
<div class="a-field">
  {#if knownAddresses.length === 0}
    <p class="a-empty">
      {context.t(
        'No known addresses yet - they are added as you send mail.',
        "Aucune adresse connue pour l'instant - elles s'ajoutent quand vous envoyez du courrier.",
        'Noch keine bekannten Adressen - sie kommen hinzu, wenn du E-Mails sendest.',
        'Aún no hay direcciones conocidas - se añaden a medida que envías correo.',
        '既知のアドレスはまだありません：メールを送ると追加されます。',
      )}
    </p>
  {:else}
    <ul class="account-list">
      {#each knownAddresses as ka (ka.id)}
        <li ondblclick={() => openEdit(ka)} oncontextmenu={(e) => openCtxMenu(e, ka)}>
          <span class="acct-name">{ka.displayName.trim() || ka.email}</span>
          {#if ka.displayName.trim()}
            <span class="acct-idents">{ka.email}</span>
          {/if}
          <span class="contact-notes-cell">{lastUsed(ka.lastSent)}</span>
          <button
            class="row-del"
            type="button"
            onclick={(e) => {
              e.stopPropagation();
              void removeRow(ka);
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
  <!-- New/edit known-address dialog (same pattern as contacts, minus notes).
       Backdrop does NOT close on click (only ✕ / Esc / Save do). -->
  <SettingsDialog
    id="known-title"
    title={editing
      ? context.t(
          'Edit known address',
          "Modifier l'adresse connue",
          'Bekannte Adresse bearbeiten',
          'Editar dirección conocida',
          '既知のアドレスを編集',
        )
      : context.t(
          'New known address',
          'Nouvelle adresse connue',
          'Neue bekannte Adresse',
          'Nueva dirección conocida',
          '既知のアドレスの追加',
        )}
    onclose={() => (modalOpen = false)}
  >
    <div class="field">
      <label for="known-name"
        >{context.t(
          'Display name',
          'Nom affiché',
          'Anzeigename',
          'Nombre para mostrar',
          '表示名',
        )}</label
      >
      <input
        id="known-name"
        type="text"
        use:focusIfEmpty
        placeholder={context.t(
          'e.g. Jane Doe',
          'p. ex. Jeanne Tremblay',
          'z. B. Max Mustermann',
          'p. ej. María García',
          '例：山田花子',
        )}
        bind:value={newName}
        onkeydown={onEnterSave}
      />
    </div>
    <div class="field">
      <label for="known-email"
        >{context.t(
          'Email address',
          'Adresse courriel',
          'E-Mail-Adresse',
          'Dirección de correo',
          'メールアドレス',
        )}</label
      >
      <input
        id="known-email"
        type="email"
        placeholder={context.t(
          'jane@example.com',
          'jeanne@example.com',
          'max@example.com',
          'maria@example.com',
          'hanako@example.com',
        )}
        bind:value={newEmail}
        onkeydown={onEnterSave}
      />
    </div>
    {#snippet footer()}
      {#if editing && confirmingDelete}
        <span class="confirm-text"
          >{context.t(
            'Remove this address from the known list?',
            'Retirer cette adresse de la liste des adresses connues?',
            'Diese Adresse aus der Liste der bekannten Adressen entfernen?',
            '¿Quitar esta dirección de la lista de direcciones conocidas?',
            'このアドレスを既知のアドレスから削除しますか？',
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
  <!-- Right-click menu on a known-address row (same pattern as the contacts
       one). -->
  <ContextMenu x={ctxMenu.x} y={ctxMenu.y} layer="settings" onclose={() => (ctxMenu = null)}>
    <button
      role="menuitem"
      onclick={() => {
        const m = ctxMenu;
        ctxMenu = null;
        if (m) openEdit(m.ka);
      }}>{context.t('Edit', 'Modifier', 'Bearbeiten', 'Editar', '編集')}</button
    >
  </ContextMenu>
{/if}
