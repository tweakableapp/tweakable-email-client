<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The right-side feeds view: an item list on top and the selected item's
  // content below - deliberately as close to the mail list + reading pane as
  // possible. The list is the shared <MessageList>; the reading pane is the
  // shared <ReadingPane> (the same shell mail uses - title bar with find /
  // zoom, the find bar, the body). What differs is passed in as two snippets:
  // `actions` (Open original + Source - a feed is read-only, so no
  // reply/forward/delete) and `meta` (sender + date, no "To").
  //
  // Remote images: a feed is opt-in (the user subscribed), so `remoteAllowed`
  // is simply true - images load via the server-side proxy, no per-sender
  // yellow bar.
  //============================================================================

  import { onMount, tick, untrack } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { FULL_DATE, formatDateIn, listDate } from '$lib/common/dateLocale';
  import { invoke, listen } from '$lib/client/backend';
  import MessageList from '$lib/client/MessageList.svelte';
  import ReadingPane from '$lib/client/ReadingPane.svelte';
  import SourceModal from '$lib/client/SourceModal.svelte';
  import { sortRows, type ListRow, type SortKey } from '$lib/client/messageList';
  import { tip } from '$lib/client/tooltip';
  import ContextMenu from '$lib/client/ContextMenu.svelte';

  const context = getAppContext();

  type FeedItem = {
    id: number;
    feedId: number;
    feedName: string;
    guid: string;
    title: string;
    author: string;
    link: string;
    contentHtml: string;
    published: number;
    unread: boolean;
  };

  const {
    feedId = null,
    title = '',
    // Owned by +page so the shared Ctrl+wheel hit-test there can zoom the feed
    // body too (the − / % / + buttons report through onmsgzoom via
    // ReadingPane).
    // All three are forwarded straight to <ReadingPane>.
    msgZoom = 1,
    onmsgzoom = (_zoom: number) => {},
    onbodyel = (_el: HTMLElement | null) => {},
    // The list column widths + sort - owned by +page, which persists them in
    // the `layout` blob; changes here are reported through onwidths /
    // onsortchange.
    senderW = 180,
    dateW = 130,
    onwidths = (_senderW: number, _dateW: number) => {},
    sortKey = 'date',
    sortAsc = false,
    onsortchange = (_key: SortKey | null, _asc: boolean) => {},
  }: {
    feedId?: number | null;
    title?: string;
    msgZoom?: number;
    onmsgzoom?: (zoom: number) => void;
    onbodyel?: (el: HTMLElement | null) => void;
    senderW?: number;
    dateW?: number;
    onwidths?: (senderW: number, dateW: number) => void;
    sortKey?: SortKey | null;
    sortAsc?: boolean;
    onsortchange?: (key: SortKey | null, asc: boolean) => void;
  } = $props();

  let items = $state<FeedItem[]>([]);
  let selectedId = $state<number | null>(null);
  const selected = $derived(items.find((i) => i.id === selectedId) ?? null);

  /**
   * List height + the source modal.
   */
  let listH = $state(260);
  const LIST_MIN = 120;
  const LIST_MAX = 900;
  let sourceOpen = $state(false);

  /**
   * The <ReadingPane> instance, so Ctrl+F / app://find can open its find bar.
   */
  let readingPaneRef = $state<{ openFind: () => void } | undefined>();

  /**
   * The list's scroll container - so a new list (feed change) and a refresh
   * that brings new items can be scrolled to where the newest item sits,
   * exactly like the mail list (see scrollToEdge / newItemEdge).
   */
  let listBody = $state<HTMLElement | null>(null);

  /**
   * The list's date: the mail list's (listDate), so the two lists read
   * identically; a fuller date (with the month's name) for the meta row,
   * matching the mail reading-pane header.
   */
  const formatDate = (secs: number) => listDate(context, secs);
  const formatDateFull = (secs: number) => formatDateIn(context.getCurrentLang(), secs, FULL_DATE);

  /**
   * Normalize a feed item to the shared list-row shape. In the unified view the
   * "sender" column shows which feed the entry came from; in a single feed it
   * shows the entry's author (falling back to the feed name).
   */
  function itemToRow(it: FeedItem): ListRow {
    return {
      id: it.id,
      hasAttachment: false,
      subject:
        it.title ||
        context.t('(untitled)', '(sans titre)', '(ohne Titel)', '(sin título)', '（タイトルなし）'),
      sender: feedId === null ? it.feedName : it.author || it.feedName,
      date: it.published,
      unread: it.unread,
    };
  }
  const rows = $derived(sortRows(items.map(itemToRow), sortKey, sortAsc));

  function sortBy(key: SortKey) {
    if (sortKey === key) onsortchange(key, !sortAsc);
    else onsortchange(key, true);
  }

  /**
   * Where a newly arrived item sits under the current sort, so a load can bring
   * it into view - the feeds counterpart of the mail list's newMailEdge. The
   * BOTTOM when sorted by date ascending (newest last), the TOP when by date
   * descending (the newest-first default). Any other column scatters new items
   * unpredictably, so the scroll is left alone (null).
   */
  function newItemEdge(): 'top' | 'bottom' | null {
    if (sortKey === 'date') return sortAsc ? 'bottom' : 'top';
    return null;
  }

  /**
   * Scroll the list to the edge where the newest item sits (see newItemEdge).
   * tick() first - the freshly assigned rows are not in the DOM yet, and
   * scrollHeight before that is the old list's.
   */
  async function scrollToEdge() {
    const edge = newItemEdge();
    if (!edge) return;
    await tick();
    if (!listBody) return;
    listBody.scrollTop = edge === 'bottom' ? listBody.scrollHeight : 0;
  }

  /**
   * `toEdge` scrolls to the newest-item edge after the load (a new list on a
   * feed change, or a refresh that brought items in); `onlyIfNew` restricts
   * that to when the list actually gained an item (the refresh case - a reload
   * that added nothing must not yank the scroll), mirroring the mail list's
   * sync behaviour.
   */
  async function loadItems(opts?: { toEdge?: boolean; onlyIfNew?: boolean }) {
    const before = new Set(items.map((i) => i.id));
    const list = await invoke<FeedItem[]>('feed_items_list', { feedId, limit: 500 });
    items = list ?? [];
    if (!items.some((i) => i.id === selectedId)) selectedId = null;
    if (opts?.toEdge) {
      const gotNew = opts.onlyIfNew ? items.some((i) => !before.has(i.id)) : true;
      if (gotNew) await scrollToEdge();
    }
  }

  async function selectItem(item: FeedItem) {
    selectedId = item.id;
    sourceOpen = false;
    if (item.unread) {
      // Optimistic local un-bold; the write is local-only (no server), no
      // queue.
      items = items.map((i) => (i.id === item.id ? { ...i, unread: false } : i));
      await invoke('feed_item_set_read', { id: item.id, read: true });
      // The feed unread total changed - let +page refresh the tray notification
      // (unread feed items count like unread inbox mail).
      window.dispatchEvent(new CustomEvent('feeds:unread-changed'));
    }
  }

  /**
   * Right-click on an item row: a small menu whose one entry is "Mark as read"
   * on an unread item, "Mark as unread" otherwise - like the mail row menu. It
   * does NOT select the row (selecting would mark it read via selectItem); it
   * only flags it.
   */
  let itemMenu = $state<{ x: number; y: number; item: FeedItem } | null>(null);

  function openItemMenu(e: MouseEvent, item: FeedItem) {
    e.preventDefault();
    itemMenu = { x: e.clientX, y: e.clientY, item };
  }

  /**
   * Set one item's read state. Local-only (a feed has no server), so an
   * optimistic flip of the row plus the single `feed_item_set_read` write - no
   * queue, no rail. `read` is the state to end up in, chosen from what the row
   * shows (an absolute set, mirroring the mail menu).
   */
  async function setItemRead(item: FeedItem, read: boolean) {
    items = items.map((i) => (i.id === item.id ? { ...i, unread: !read } : i));
    await invoke('feed_item_set_read', { id: item.id, read });
    // Feed unread total changed - refresh +page's tray notification.
    window.dispatchEvent(new CustomEvent('feeds:unread-changed'));
  }

  function openOriginal() {
    if (selected?.link) void invoke('open_url', { url: selected.link });
  }

  // Reload when the selected feed changes (a NEW list) - scroll to the
  // newest-item edge (top for the date-descending default), like opening a mail
  // folder does.
  // The load runs under `untrack` so the effect depends on `feedId` ONLY:
  // loadItems reads `items` (and `selectedId`) before its first await, so
  // without it the effect would subscribe to `items`, re-run on its own
  // assignment, and reload the list forever (a constant CPU burn while the
  // feeds view is open).
  $effect(() => {
    feedId;
    untrack(() => void loadItems({ toEdge: true }));
  });

  function resizeList(e: PointerEvent) {
    e.preventDefault();
    const startY = e.clientY;
    const startVal = listH;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      listH = Math.min(LIST_MAX, Math.max(LIST_MIN, startVal + (ev.clientY - startY)));
    };
    const up = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  onMount(() => {
    const unlisten: Array<() => void> = [];
    // Ctrl+F opens the find bar (the DOM path; app://find below covers the body
    // frame).
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && itemMenu) {
        e.stopPropagation();
        itemMenu = null;
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
        if (!selected) return;
        e.preventDefault();
        readingPaneRef?.openFind();
      }
    };
    window.addEventListener('keydown', onKey);
    // "Mark all as read" from the folder tree (+page dispatches this DOM event)
    // clears the unread flags in the DB; reload so the rows on screen un-bold.
    const onReadChanged = () => void loadItems();
    window.addEventListener('feeds:read-changed', onReadChanged);
    // A refresh finishing (the Update button / a row's Update / the 30-min
    // poll) means new items may exist - reload so they appear, and scroll to
    // the newest-item edge WHEN the list actually gained one, matching the mail
    // list after a sync.
    unlisten.push(listen('feed://done', () => void loadItems({ toEdge: true, onlyIfNew: true })));
    // Ctrl+F while the focus is inside the sealed body frame (the main process
    // catches it).
    unlisten.push(listen('app://find', () => readingPaneRef?.openFind()));
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('feeds:read-changed', onReadChanged);
      unlisten.forEach((fn) => fn());
    };
  });
</script>

<div class="feeds-view">
  <div class="pane-list" style="height: {listH}px">
    <header class="section-head">
      <h2 class="section-title feed-list-title">
        <!-- The RSS glyph before the feed name, mirroring the folder icon in
             the mail list header. A full-colour brand icon, so an <img> (not an
             inline currentColor SVG like the mail folder). -->
        <img class="fl-icon" src="/images/feed.svg" alt="" aria-hidden="true" />
        <span class="fl-text"
          >{title ||
            context.t(
              'All feeds',
              'Tous les flux',
              'Alle Feeds',
              'Todos los canales',
              'すべてのフィード',
            )}</span
        >
      </h2>
    </header>
    <div class="section-body" bind:this={listBody}>
      <MessageList
        {rows}
        {sortKey}
        {sortAsc}
        {senderW}
        {dateW}
        {onwidths}
        {selectedId}
        ctxTargetId={itemMenu?.item.id ?? null}
        emptyText={context.t(
          'No items yet. Press "Update" to fetch.',
          "Aucun article pour l'instant. Appuyez sur « Mettre à jour » pour les relever.",
          'Noch keine Einträge. Klicke auf „Aktualisieren“, um sie abzurufen.',
          'Aún no hay elementos. Pulsa “Actualizar” para obtenerlos.',
          '記事はまだありません。「更新」を押して取得してください。',
        )}
        {formatDate}
        onsort={sortBy}
        onselect={(id) => {
          const it = items.find((i) => i.id === id);
          if (it) void selectItem(it);
        }}
        oncontextmenu={(e, id) => {
          const it = items.find((i) => i.id === id);
          if (it) openItemMenu(e, it);
        }}
      />
    </div>
    <div
      class="resize-y"
      role="separator"
      aria-orientation="horizontal"
      onpointerdown={resizeList}
      use:tip={context.t(
        'Drag to resize',
        'Glisser pour redimensionner',
        'Ziehen, um die Größe zu ändern',
        'Arrastra para cambiar el tamaño',
        'ドラッグしてサイズを変更',
      )}
    ></div>
  </div>

  <!-- The reading pane is the shared <ReadingPane> (the same shell mail uses).
       `actions` = Open original + Source (a feed is read-only); `meta` =
       sender + date (no "To"). remoteAllowed is a constant true - a subscribed
       feed is opt-in, so there is no per-sender yellow bar. -->
  <ReadingPane
    bind:this={readingPaneRef}
    {msgZoom}
    {onmsgzoom}
    {onbodyel}
    open={!!selected}
    subject={selected?.title ||
      context.t('(untitled)', '(sans titre)', '(ohne Titel)', '(sin título)', '（タイトルなし）')}
    emptyText={context.t(
      'Select an item to read it.',
      'Choisissez un article pour le lire.',
      'Wähle einen Eintrag aus, um ihn zu lesen.',
      'Selecciona un elemento para leerlo.',
      '記事を選択すると表示されます。',
    )}
    html={selected?.contentHtml ?? ''}
    remoteAllowed={true}
    frameKey={selected ? `feed:${selected.id}` : ''}
  >
    {#snippet actions()}
      {#if selected}
        <!-- Open the original article in the OS browser - the feed's main
             action, so it comes first, in the primary blue (like mail's
             Reply). -->
        {#if selected.link}
          <button class="section-action primary" onclick={openOriginal}
            >{context.t(
              'Open original',
              "Ouvrir l'original",
              'Original öffnen',
              'Abrir el original',
              '元のページを開く',
            )}</button
          >
        {/if}
        <!-- Source: the item's raw HTML (shown directly in the same modal mail
             uses for a message's raw source). -->
        <button class="section-action" onclick={() => (sourceOpen = true)}
          >{context.t('Source', 'Source', 'Quelltext', 'Código fuente', 'ソース')}</button
        >
      {/if}
    {/snippet}
    {#snippet meta()}
      {#if selected}
        <span class="meta-item">
          <img class="meta-sender-icon" src="/images/user.png" alt="" aria-hidden="true" />
          <span class="meta-value">{selected.author || selected.feedName}</span>
        </span>
        {#if selected.published > 0}
          <span class="meta-item meta-date">
            <span class="meta-value meta-datevalue">{formatDateFull(selected.published)}</span>
          </span>
        {/if}
      {/if}
    {/snippet}
  </ReadingPane>
  {#if selected && sourceOpen}
    <SourceModal text={selected.contentHtml} onclose={() => (sourceOpen = false)} />
  {/if}

  {#if itemMenu}
    <!-- Right-click menu on a feed-item row: "Mark as read" on an unread item,
         "Mark as unread" otherwise. Same backdrop-dismiss shape as the mail row
         menu. -->
    <ContextMenu x={itemMenu.x} y={itemMenu.y} onclose={() => (itemMenu = null)}>
      <button
        role="menuitem"
        onclick={() => {
          const m = itemMenu;
          itemMenu = null;
          if (m) void setItemRead(m.item, m.item.unread);
        }}
        >{itemMenu.item.unread
          ? context.t(
              'Mark as read',
              'Marquer comme lu',
              'Als gelesen markieren',
              'Marcar como leído',
              '既読にする',
            )
          : context.t(
              'Mark as unread',
              'Marquer comme non lu',
              'Als ungelesen markieren',
              'Marcar como no leído',
              '未読にする',
            )}</button
      >
    </ContextMenu>
  {/if}
</div>

<style lang="scss">
  // The whole view fills the right pane and stacks list-over-reading, like the
  // mail `.right` column. The reading-pane chrome is styled by
  // ReadingPane.svelte; only the list pane and this component's snippet content
  // are styled here.
  .feeds-view {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  // --- Panes: the same as the mail layout (+page), so the split looks
  //     identical.
  .pane-list {
    position: relative;
    flex: 0 0 auto;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--color-bg);
    color: var(--color-text);
    padding-bottom: 8px; // reserve the drag divider's 8px (absolutely positioned)
  }

  .section-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }

  // --- The list-over-reading divider: the same as the mail `.resize-y` in
  //     +page (the 8px hit area + the centered 2px line that thickens and
  //     darkens on hover), so it is the same bar the user knows from mail.
  .resize-y {
    position: absolute;
    left: 0;
    bottom: 0;
    width: 100%;
    height: 8px;
    cursor: ns-resize;
    z-index: 5;
    touch-action: none;
    background: var(--color-bg);

    &::before {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      top: 50%;
      transform: translateY(-50%);
      height: 2px;
      background: var(--color-border-strong);
      transition: background 0.12s ease;
    }

    &:hover::before,
    &:active::before {
      height: 3px;
      background: var(--color-primary-dark);
    }
  }

  // --- The list header title bar, the same as mail's. ---
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px 5px 12px;
    border-bottom: 1px solid var(--color-border);
  }

  .section-title {
    margin: 0;
    font-size: 0.82rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--color-heading);
  }

  // A flex row [icon][name], mirroring the mail list header's `.list-title`.
  .feed-list-title {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .fl-icon {
    flex: none;
    width: 15px;
    height: 15px;
    object-fit: contain;
  }

  // The name is what truncates, so the icon always stays visible.
  .fl-text {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 0.98rem;
  }

  // --- The `actions` snippet buttons (Open original / Source). Same quiet
  // section-bar button as mail; ReadingPane applies the compact reading-pane
  // padding to them via its `.head-actions :global(.section-action)` rule. ---
  .section-action {
    flex: none;
    padding: 0.15rem 0.5rem;
    font-size: 0.75rem;
    font-weight: 500;
    line-height: 1.3;
    background: var(--color-hover);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 4px;
    cursor: pointer;

    &:hover:not(:disabled) {
      background: var(--color-select);
      border-color: var(--color-accent);
      color: var(--color-heading);
    }
  }

  // "Open original" is the feed's main action, so it gets the same solid
  // primary blue as mail's Reply button (`.section-action.primary` in
  // +page.svelte).
  .section-action.primary {
    font-weight: 600;
    background: var(--color-action);
    border-color: var(--color-action);
    color: var(--color-action-text);

    &:hover:not(:disabled) {
      // Darker than the resting blue (not lighter) so the white label keeps
      // strong contrast on hover.
      background: var(--color-action-hover);
      border-color: var(--color-action-hover);
      color: var(--color-action-text);
    }
  }

  // --- The `meta` snippet content (sender + date), the same as mail's
  // `.read-meta` children (the container is styled by ReadingPane). ---
  .meta-item {
    display: flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
  }

  .meta-date {
    border-left: 1px solid var(--color-border-strong);
    padding-left: 16px;
    flex: none;
  }

  .meta-value {
    min-width: 0;
    color: var(--color-text);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .meta-sender-icon {
    flex: none;
    width: 0.95em;
    height: 0.95em;
    object-fit: contain;
    opacity: 0.7;
    align-self: center;
  }

  .meta-datevalue {
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }
</style>
