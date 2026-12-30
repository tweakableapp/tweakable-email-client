<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
FeedsSettings.svelte - Settings > Feeds: the subscribed content feeds (RSS /
Atom, the `feeds` table), listed in the pane and created / edited through a
small dialog (the "+" button, or double-click / right-click > Edit on a row). A
feed is a display name + a URL; the main page fetches them and shows them in its
folder tree (it hears `feeds:changed` after every change here).

Mounted while the section shows (it loads the list then). Its pane markup sits
in AppSettings' column, so the column's rules style it (AppSettings' `.a-set-col
:global(...)` rules). `escape()` closes the topmost of its menu / dialog
(Settings calls it on Esc).
=============================================================================-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke } from '../backend';
  import { tip } from '../tooltip';
  import ContextMenu from '../ContextMenu.svelte';
  import SettingsDialog from '../SettingsDialog.svelte';
  import { focusIfEmpty, nameCollator, type Attempt } from './sectionKit';

  const context = getAppContext();

  const { attempt }: { attempt: Attempt } = $props();

  type Feed = {
    id: number;
    name: string;
    url: string;
  };
  let feeds = $state<Feed[]>([]);
  let modalOpen = $state(false);
  /**
   * null = creating
   */
  let editing = $state<Feed | null>(null);
  let newName = $state('');
  let newUrl = $state('');
  let confirmingDelete = $state(false);
  let ctxMenu = $state<{ x: number; y: number; feed: Feed } | null>(null);
  const canSave = $derived(!!newUrl.trim());

  /**
   * The backend orders them (name, then URL); same collator as contacts (case-
   * and accent-insensitive).
   */
  async function load() {
    const list = (await invoke('feeds_list')) as Feed[] | undefined;
    if (list) feeds = sortFeeds(list);
  }

  /**
   * Sort by display name, then URL as a stable tiebreaker.
   */
  function sortFeeds(list: Feed[]): Feed[] {
    return [...list].sort(
      (a, b) => nameCollator.compare(a.name, b.name) || nameCollator.compare(a.url, b.url),
    );
  }

  function openNew() {
    editing = null;
    newName = '';
    newUrl = '';
    confirmingDelete = false;
    modalOpen = true;
  }

  function openEdit(feed: Feed) {
    editing = feed;
    newName = feed.name;
    newUrl = feed.url;
    confirmingDelete = false;
    modalOpen = true;
  }

  function openCtxMenu(e: MouseEvent, feed: Feed) {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY, feed };
  }

  async function save() {
    if (!canSave) return;
    const input = { name: newName.trim(), url: newUrl.trim() };
    if (editing) {
      const id = editing.id;
      const r = await attempt<Feed>('feed_update', { id, input });
      if (!r.ok) return;
      feeds = sortFeeds(feeds.map((f) => (f.id === id ? r.value : f)));
    } else {
      const r = await attempt<Feed>('feed_create', { input });
      if (!r.ok) return;
      feeds = sortFeeds([...feeds, r.value]);
    }
    modalOpen = false;
    // Let the main page reload its feeds (and fetch a newly added feed).
    window.dispatchEvent(new CustomEvent('feeds:changed'));
  }

  async function remove() {
    if (!editing) return;
    const id = editing.id;
    if (!(await attempt('feed_delete', { id })).ok) return;
    feeds = feeds.filter((f) => f.id !== id);
    modalOpen = false;
    window.dispatchEvent(new CustomEvent('feeds:changed'));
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
      'Subscribed feeds',
      'Flux suivis',
      'Abonnierte Feeds',
      'Canales suscritos',
      '購読中のフィード',
    )}
  </h2>
  <button class="pane-add" type="button" onclick={openNew}
    >{context.t(
      '+ Add feed',
      '+ Ajouter un flux',
      '+ Feed hinzufügen',
      '+ Añadir canal',
      '+ フィードを追加',
    )}</button
  >
</div>
<p class="a-help">
  {context.t(
    'RSS / Atom feeds you follow. They show under "Feeds" in the folder tree, and are refreshed every 30 minutes and by the Update button.',
    "Les flux RSS / Atom que vous suivez. Ils apparaissent sous « Flux » dans l'arbre des dossiers et sont rafraîchis toutes les 30 minutes et par le bouton Mettre à jour.",
    'RSS-/Atom-Feeds, denen du folgst. Sie erscheinen unter „Feeds“ in der Ordnerliste und werden alle 30 Minuten sowie mit der Schaltfläche „Aktualisieren“ neu abgerufen.',
    'Los canales RSS / Atom que sigues. Aparecen en “Canales” en el árbol de carpetas y se actualizan cada 30 minutos y con el botón Actualizar.',
    'フォローしているRSS / Atomフィードです。フォルダーツリーの「フィード」の下に表示され、30分ごとと「更新」ボタンで更新されます。',
  )}
</p>
<div class="a-field">
  {#if feeds.length === 0}
    <p class="a-empty">
      {context.t(
        'No feeds yet.',
        "Aucun flux pour l'instant.",
        'Noch keine Feeds.',
        'Aún no hay canales.',
        'フィードはまだありません。',
      )}
    </p>
  {:else}
    <ul class="account-list">
      {#each feeds as feed (feed.id)}
        <li ondblclick={() => openEdit(feed)} oncontextmenu={(e) => openCtxMenu(e, feed)}>
          <span class="acct-name"
            >{feed.name.trim() ||
              context.t(
                '(no name)',
                '(sans nom)',
                '(ohne Namen)',
                '(sin nombre)',
                '（名前なし）',
              )}</span
          >
          <span class="contact-notes-cell" use:tip={feed.url}>{feed.url}</span>
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if modalOpen}
  <!-- New/edit-feed dialog: a small modal above the settings one.
       Backdrop does NOT close on click (only ✕ / Esc / Save do). -->
  <SettingsDialog
    id="feed-title"
    title={editing
      ? context.t(
          'Edit feed',
          'Modifier le flux',
          'Feed bearbeiten',
          'Editar canal',
          'フィードを編集',
        )
      : context.t('New feed', 'Nouveau flux', 'Neuer Feed', 'Nuevo canal', '新しいフィード')}
    onclose={() => (modalOpen = false)}
  >
    <div class="field">
      <label for="feed-name"
        >{context.t(
          'Display name',
          'Nom affiché',
          'Anzeigename',
          'Nombre para mostrar',
          '表示名',
        )}</label
      >
      <input
        id="feed-name"
        type="text"
        use:focusIfEmpty
        placeholder={context.t(
          'e.g. Manjaro Stable Updates',
          'p. ex. Mises à jour Manjaro Stable',
          'z. B. Manjaro Stable Updates',
          'p. ej. Actualizaciones de Manjaro Stable',
          '例：Manjaro Stable Updates',
        )}
        bind:value={newName}
        onkeydown={onEnterSave}
      />
    </div>
    <div class="field">
      <label for="feed-url"
        >{context.t('Feed URL', 'URL du flux', 'Feed-URL', 'URL del canal', 'フィードのURL')}</label
      >
      <input
        id="feed-url"
        type="url"
        placeholder={context.t(
          'https://example.com/feed.rss',
          'https://example.com/flux.rss',
          'https://example.com/feed.rss',
          'https://example.com/feed.rss',
          'https://example.com/feed.rss',
        )}
        bind:value={newUrl}
        onkeydown={onEnterSave}
      />
    </div>
    {#snippet footer()}
      {#if editing && confirmingDelete}
        <!-- Confirm step: the footer swaps to the question + Delete/Cancel. -->
        <span class="confirm-text"
          >{context.t(
            'Delete this feed?',
            'Supprimer ce flux?',
            'Diesen Feed löschen?',
            '¿Eliminar este canal?',
            'このフィードを削除しますか？',
          )}</span
        >
        <button class="button btn-danger" onclick={() => void remove()}
          >{context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}</button
        >
        <button class="button btn-secondary" onclick={() => (confirmingDelete = false)}
          >{context.t('Cancel', 'Annuler', 'Abbrechen', 'Cancelar', 'キャンセル')}</button
        >
      {:else}
        {#if editing}
          <button class="button btn-danger delete" onclick={() => (confirmingDelete = true)}
            >{context.t('Delete', 'Supprimer', 'Löschen', 'Eliminar', '削除')}</button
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
  <!-- Right-click menu on a feed row. -->
  <ContextMenu x={ctxMenu.x} y={ctxMenu.y} layer="settings" onclose={() => (ctxMenu = null)}>
    <button
      role="menuitem"
      onclick={() => {
        const m = ctxMenu;
        ctxMenu = null;
        if (m) openEdit(m.feed);
      }}>{context.t('Edit', 'Modifier', 'Bearbeiten', 'Editar', '編集')}</button
    >
  </ContextMenu>
{/if}
