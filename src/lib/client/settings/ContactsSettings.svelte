<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
ContactsSettings.svelte - Settings > Contacts: the local address book (the
`contacts` table), listed in the pane with a one-line preview of each contact's
notes, created / edited through a small dialog (the "+" button, or double-click
/ right-click > Edit on a row), and filled from a Thunderbird address-book CSV
export ("Import from TB CSV").

Mounted while the section shows (it loads the list then). Its pane markup sits
in AppSettings' column, so the column's rules style it (AppSettings'
`.a-set-col` `:global` rules). `escape()` closes the topmost of its menu /
dialog (Settings calls it on Esc).
=============================================================================-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke, invokeStrict, mailBridge } from '../backend';
  import { tip } from '../tooltip';
  import ContextMenu from '../ContextMenu.svelte';
  import SettingsDialog from '../SettingsDialog.svelte';
  import { focusIfEmpty, nameCollator, type Attempt } from './sectionKit';

  const context = getAppContext();

  const { attempt }: { attempt: Attempt } = $props();

  type Contact = {
    id: number;
    displayName: string;
    email: string;
    notes: string;
  };
  let contacts = $state<Contact[]>([]);
  let modalOpen = $state(false);
  /**
   * null = creating
   */
  let editing = $state<Contact | null>(null);
  let newName = $state('');
  let newEmail = $state('');
  let newNotes = $state('');
  let confirmingDelete = $state(false);
  let ctxMenu = $state<{ x: number; y: number; contact: Contact } | null>(null);
  const canSave = $derived(!!newEmail.trim());

  /**
   * The backend orders them (name, then address); the collator (sectionKit.ts)
   * re-sorts.
   */
  async function load() {
    importMsg = '';
    const list = (await invoke('contacts_list')) as Contact[] | undefined;
    if (list) contacts = sortContacts(list);
  }

  /**
   * Sort by display name, then email as a stable tiebreaker.
   */
  function sortContacts(list: Contact[]): Contact[] {
    return [...list].sort(
      (a, b) =>
        nameCollator.compare(a.displayName, b.displayName) ||
        nameCollator.compare(a.email, b.email),
    );
  }

  function openNew() {
    editing = null;
    newName = '';
    newEmail = '';
    newNotes = '';
    confirmingDelete = false;
    modalOpen = true;
  }

  function openEdit(contact: Contact) {
    editing = contact;
    newName = contact.displayName;
    newEmail = contact.email;
    newNotes = contact.notes;
    confirmingDelete = false;
    modalOpen = true;
  }

  function openCtxMenu(e: MouseEvent, contact: Contact) {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY, contact };
  }

  async function save() {
    if (!canSave) return;
    const input = {
      displayName: newName.trim(),
      email: newEmail.trim(),
      notes: newNotes.trim(),
    };
    if (editing) {
      const id = editing.id;
      const r = await attempt<Contact>('contact_update', { id, input });
      if (!r.ok) return;
      contacts = sortContacts(contacts.map((c) => (c.id === id ? r.value : c)));
    } else {
      const r = await attempt<Contact>('contact_create', { input });
      if (!r.ok) return;
      contacts = sortContacts([...contacts, r.value]);
    }
    modalOpen = false;
  }

  async function remove() {
    if (!editing) return;
    const id = editing.id;
    if (!(await attempt('contact_delete', { id })).ok) return;
    contacts = contacts.filter((c) => c.id !== id);
    modalOpen = false;
  }

  function onEnterSave(e: KeyboardEvent) {
    if (e.key === 'Enter') void save();
  }

  /**
   * Import from a Thunderbird address-book CSV export. The main process's file
   * dialog picks the file; the backend reads each row's Display Name + Primary
   * Email (Nickname and Notes go into the notes) and skips any email already
   * known. A short result line shows above the list.
   */
  let importMsg = $state('');
  let importing = $state(false);

  async function importCsv() {
    if (importing) return;
    importing = true;
    importMsg = '';
    try {
      // The main process's native file dialog picks the CSV; the backend reads
      // it.
      const path = await mailBridge()?.openFileDialog?.({
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (!path) return; // cancelled
      const res = await invokeStrict<{
        imported: number;
        skipped: number;
        contacts: Contact[];
      }>('contacts_import_tb_csv', { path });
      if (!res) return;
      contacts = sortContacts(res.contacts);
      importMsg = context.t(
        `Imported ${res.imported}, skipped ${res.skipped}.`,
        `${res.imported} importé(s), ${res.skipped} ignoré(s).`,
      );
    } catch (e) {
      importMsg = context.t(`Import failed: ${String(e)}`, `Échec de l'importation : ${String(e)}`);
    } finally {
      importing = false;
    }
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
  <h2>{context.t('Address book', "Carnet d'adresses")}</h2>
  <div class="pane-actions">
    <button
      class="a-btn a-btn-ghost"
      type="button"
      disabled={importing}
      onclick={() => void importCsv()}
      >{context.t('Import from TB CSV', 'Importer un CSV Thunderbird')}</button
    >
    <button class="pane-add" type="button" onclick={openNew}
      >{context.t('+ Add contact', '+ Ajouter un contact')}</button
    >
  </div>
</div>
{#if importMsg}
  <p class="a-help">{importMsg}</p>
{/if}
<div class="a-field">
  {#if contacts.length === 0}
    <p class="a-empty">
      {context.t('No contacts yet.', "Aucun contact pour l'instant.")}
    </p>
  {:else}
    <ul class="account-list">
      {#each contacts as contact (contact.id)}
        <li ondblclick={() => openEdit(contact)} oncontextmenu={(e) => openCtxMenu(e, contact)}>
          <span class="acct-name"
            >{contact.displayName.trim() || context.t('(no name)', '(sans nom)')}</span
          >
          <span class="acct-idents">{contact.email}</span>
          {#if contact.notes.trim()}
            <!-- A one-line preview; CSS ellipsis truncates it, the tooltip
                 shows it all. -->
            <span class="contact-notes-cell" use:tip={contact.notes}>{contact.notes}</span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if modalOpen}
  <!-- New/edit-contact dialog: a small modal above the settings one.
       Backdrop does NOT close on click (only ✕ / Esc / Save do). -->
  <SettingsDialog
    id="contact-title"
    title={editing
      ? context.t('Edit contact', 'Modifier le contact')
      : context.t('New contact', 'Nouveau contact')}
    onclose={() => (modalOpen = false)}
  >
    <div class="field">
      <label for="contact-name">{context.t('Display name', 'Nom affiché')}</label>
      <input
        id="contact-name"
        type="text"
        use:focusIfEmpty
        placeholder={context.t('e.g. Jane Doe', 'p. ex. Jeanne Tremblay')}
        bind:value={newName}
        onkeydown={onEnterSave}
      />
    </div>
    <div class="field">
      <label for="contact-email">{context.t('Email address', 'Adresse courriel')}</label>
      <input
        id="contact-email"
        type="email"
        placeholder={context.t('jane@example.com', 'jeanne@example.com')}
        bind:value={newEmail}
        onkeydown={onEnterSave}
      />
    </div>
    <div class="field">
      <label for="contact-notes">{context.t('Notes', 'Notes')}</label>
      <!-- Free-text notes: Enter inserts a newline here, so it does NOT save
           (unlike the single-line fields above). -->
      <textarea
        id="contact-notes"
        class="contact-notes"
        rows="5"
        placeholder={context.t(
          'Anything you want to remember about this contact',
          'Tout ce que vous voulez retenir sur ce contact',
        )}
        bind:value={newNotes}></textarea>
    </div>
    {#snippet footer()}
      {#if editing && confirmingDelete}
        <!-- Confirm step: the footer swaps to the question + Delete/Cancel. -->
        <span class="confirm-text"
          >{context.t('Delete this contact?', 'Supprimer ce contact?')}</span
        >
        <button class="button btn-danger" onclick={() => void remove()}
          >{context.t('Delete', 'Supprimer')}</button
        >
        <button class="button btn-secondary" onclick={() => (confirmingDelete = false)}
          >{context.t('Cancel', 'Annuler')}</button
        >
      {:else}
        {#if editing}
          <button class="button btn-danger delete" onclick={() => (confirmingDelete = true)}
            >{context.t('Delete', 'Supprimer')}</button
          >
        {/if}
        <button class="button" disabled={!canSave} onclick={() => void save()}
          >{context.t('Save', 'Enregistrer')}</button
        >
      {/if}
    {/snippet}
  </SettingsDialog>
{/if}

{#if ctxMenu}
  <!-- Right-click menu on a contact row (same pattern as the accounts one). -->
  <ContextMenu x={ctxMenu.x} y={ctxMenu.y} layer="settings" onclose={() => (ctxMenu = null)}>
    <button
      role="menuitem"
      onclick={() => {
        const m = ctxMenu;
        ctxMenu = null;
        if (m) openEdit(m.contact);
      }}>{context.t('Edit', 'Modifier')}</button
    >
  </ContextMenu>
{/if}

<style lang="scss">
  // The pane head's buttons ("Import", "+").
  .pane-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  // "Notes": a multi-line field, vertically resizable, comfortable line height
  // for free text.
  :global(.modal-dialog .modal-form textarea.contact-notes) {
    resize: vertical;
    min-height: 4.5rem;
    line-height: 1.45;
  }
</style>
