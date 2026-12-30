<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The shared reading-pane SHELL: the title bar (subject + the built-in find
  // toggle and zoom cluster, then a parent-supplied `actions` snippet), the
  // meta row (a parent-supplied `meta` snippet), the find bar, and the body -
  // which is the shared <MessageFrame>. Used by the mail view
  // (src/routes/+page.svelte), the feeds view (FeedsView.svelte) and the .eml
  // viewer (EmlViewer.svelte), so there is one source of truth for the
  // find/zoom state, the find bar and the body wiring. A subject cut by the
  // ellipsis shows whole in a tooltip once the pointer rests 500 ms on it
  // (Tooltip.svelte).
  //
  // What differs between mail and feeds is passed in as two snippets:
  //   - `actions` - the extra header buttons after find + zoom (mail: the font
  //     toggle, continue / reply / reply-all / forward / spam / delete; feeds:
  //     source + open-original);
  //   - `meta` - the meta-row content (mail: From/To/Date + badges; feeds:
  //     sender + date).
  // They render in the PARENT's scope, so their own CSS (`.section-action`
  // variants, `.meta-*`, the badge components) stays with the parent - this
  // component only styles the containers and its own built-in controls.
  //
  // BOUNDARY: like <MessageFrame>, this is policy-free. Remote-image POLICY
  // (who is allowed, the chooser, the storage) and the modals (Source /
  // RemoteImages) stay in the parent; this just forwards
  // `remoteAllowed`/`remoteBlocked` and the "Allow" click
  // (`onRequestAllowRemote`) to the frame.
  //============================================================================

  import { onMount, tick, untrack } from 'svelte';
  import type { Snippet } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import MessageFrame from '$lib/client/MessageFrame.svelte';
  import { listen } from '$lib/client/backend';
  import { tip } from '$lib/client/tooltip';
  import Tooltip from '$lib/client/Tooltip.svelte';
  import { HoverTip } from '$lib/client/hoverTip.svelte';
  import { appearancePrefs, followAppearancePrefs } from '$lib/client/appearancePrefs.svelte';

  const context = getAppContext();

  const {
    // Whether a message/item is selected. When false the pane shows only the
    // empty placeholder (emptyText); the chrome + body render only when open.
    open = false,
    subject = '',
    emptyText = '',
    // Right-click on the empty placeholder (mail: the "Open an .eml file…"
    // menu). Omitted = the default.
    onemptycontextmenu = undefined,
    // Body pass-through to <MessageFrame>.
    html = '',
    text = '',
    loading = false,
    error = '',
    remoteAllowed = false,
    remoteBlocked = false,
    // Force the preferred message font onto the body (the parent's font
    // toggle). Pass-through to <MessageFrame>; display-only.
    forceDefaultFont = false,
    // The preferred message font name (Settings -> Appearance). Pass-through to
    // <MessageFrame>; '' = the system UI font.
    fontName = '',
    frameKey = '',
    onRequestAllowRemote = () => {},
    // A term combined with the find-bar term for highlighting. Mail passes its
    // LIST-search term so a row kept for a content hit opens with that hit
    // marked; feeds pass ''. The find bar wins when it has a query.
    baseTerm = '',
    // The message zoom is owned by the parent (so the mail Ctrl+wheel path in
    // src/routes/+page.svelte can drive it too); the − / % / + buttons report
    // through onmsgzoom.
    msgZoom = 1,
    onmsgzoom = (_zoom: number) => {},
    // Reports the inner scroll container, so the parent's app://ctrl-wheel
    // hit-test can find it.
    onbodyel = (_el: HTMLElement | null) => {},
    actions = undefined,
    meta = undefined,
    // Optional bar under the body (mail: the attachments pill). Omitted = no
    // bar.
    footer = undefined,
  }: {
    open?: boolean;
    subject?: string;
    emptyText?: string;
    onemptycontextmenu?: (e: MouseEvent) => void;
    html?: string;
    text?: string;
    loading?: boolean;
    error?: string;
    remoteAllowed?: boolean;
    remoteBlocked?: boolean;
    forceDefaultFont?: boolean;
    fontName?: string;
    frameKey?: string;
    onRequestAllowRemote?: () => void;
    baseTerm?: string;
    msgZoom?: number;
    onmsgzoom?: (zoom: number) => void;
    onbodyel?: (el: HTMLElement | null) => void;
    actions?: Snippet;
    meta?: Snippet;
    footer?: Snippet;
  } = $props();

  /**
   * A subject cut by the ellipsis shows whole in a tooltip (Tooltip.svelte)
   * once the pointer rests on it; it closes when the subject changes.
   */
  const tips = new HoverTip();
  $effect(() => {
    void subject;
    untrack(tips.close);
  });

  /**
   * == Find in the open body (magnifier / Ctrl+F) - a recessed bar with an
   * input and a hit count that highlights every occurrence of the query in the
   * body on screen (via <MessageFrame>). No next/previous: the frame is
   * script-free, so all hits are marked at once. The query is debounced because
   * each change rebuilds the HTML frame. ==//
   */
  let findOpen = $state(false);
  let findQuery = $state('');
  let findApplied = $state('');
  let findInput = $state<HTMLInputElement | null>(null);
  let findTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Nothing highlighted while the bar is closed, so closing drops the marks
   * without forgetting the query.
   */
  const findTerm = $derived(findOpen ? findApplied.trim() : '');
  /**
   * What the body is actually highlighted with: the find bar wins, else the
   * parent's baseTerm (mail's list search) so a row kept by that filter opens
   * with the matched words already marked.
   */
  const bodyTerm = $derived(findTerm !== '' ? findTerm : baseTerm);
  /**
   * Find-hit count in the body on screen, reported back by <MessageFrame>.
   */
  let bodyMatches = $state(0);
  /**
   * The find bar's count of those hits.
   */
  const matchesText = $derived.by(() => {
    const n = bodyMatches;
    if (n === 0)
      return context.t(
        'Not found',
        'Introuvable',
        'Nicht gefunden',
        'No encontrado',
        '見つかりません',
      );
    return context.t(
      `${n} found`,
      `${n} ${n > 1 ? 'trouvés' : 'trouvé'}`,
      `${n} gefunden`,
      `${n} ${n === 1 ? 'encontrado' : 'encontrados'}`,
      `${n}件見つかりました`,
    );
  });
  /**
   * The inner scroll container (find scrolls its first hit into view), reported
   * out through onbodyel whenever it is (re)mounted.
   */
  let bodyEl = $state<HTMLElement | null>(null);
  $effect(() => onbodyel(bodyEl));

  function onFindInput() {
    if (findTimer !== null) clearTimeout(findTimer);
    findTimer = setTimeout(() => {
      findTimer = null;
      findApplied = findQuery;
    }, 200);
  }

  function cancelFindTimer() {
    if (findTimer === null) return;
    clearTimeout(findTimer);
    findTimer = null;
  }

  /**
   * Exposed to the parent (reached via bind:this) so its Ctrl+F / app://find
   * can open the bar. Nothing to search without an open message, so ignored
   * then.
   */
  export function openFind() {
    if (!open) return;
    findOpen = true;
    queueMicrotask(() => {
      findInput?.focus();
      findInput?.select();
    });
  }

  function closeFind() {
    cancelFindTimer();
    findOpen = false;
  }

  function toggleFind() {
    if (findOpen) closeFind();
    else openFind();
  }

  function clearFind() {
    cancelFindTimer();
    findQuery = '';
    findApplied = '';
  }

  /**
   * Esc clears a non-empty query, else closes the bar; Enter applies
   * immediately.
   */
  function onFindKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (findQuery !== '') clearFind();
      else closeFind();
      return;
    }
    if (e.key === 'Enter') {
      cancelFindTimer();
      findApplied = findQuery;
    }
  }

  /**
   * == Message zoom - the − / % / + cluster scaling only the body via
   * <MessageFrame>. msgZoom is the parent's, so the mail Ctrl+wheel path drives
   * it. ==//
   */
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.1;

  function setMsgZoom(v: number) {
    // Round to one decimal so repeated steps don't drift (1.2000000000000002).
    onmsgzoom(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(v * 10) / 10)));
  }
  const msgZoomIn = () => setMsgZoom(msgZoom + ZOOM_STEP);
  const msgZoomOut = () => setMsgZoom(msgZoom - ZOOM_STEP);
  const msgZoomReset = () => setMsgZoom(1);
  followAppearancePrefs();

  /**
   * The URL of the link under the pointer, shown in the bottom status bar (null
   * = none). It comes from the app's main process (app://link-hover, Electron's
   * update-target-url): the sealed message frame can't report a hover to this
   * document. No filtering: when the .eml viewer's pane sits over the mail /
   * feeds one, both get the URL, and only the one on top is visible.
   */
  let hoverUrl = $state<string | null>(null);
  onMount(() =>
    listen<{ url: string | null }>('app://link-hover', (p) => {
      hoverUrl = p?.url ?? null;
    }),
  );

  // Park the first hit in view - for a new term AND for a newly opened message.
  // Plain-text bodies only (they are in this document; the HTML frame is
  // script-free and cannot be scrolled from here). tick() first so the marks
  // are in the DOM.
  $effect(() => {
    const term = bodyTerm;
    const body = text ?? '';
    void tick().then(() => {
      if (term === '' || body === '') return;
      bodyEl?.querySelector('mark.jfind')?.scrollIntoView({ block: 'center' });
    });
  });
</script>

<div class="pane-read">
  {#if open}
    <header class="section-head read-head">
      <h3 class="section-title read-subject" {@attach tips.on(() => subject, '.read-head')}>
        {subject}
      </h3>
      <div class="head-actions">
        <!-- Find in the body: the same magnifier + recessed bar the list search
             uses, applied to the open body. Ctrl+F opens it too (openFind). -->
        <button
          class="icon-btn find-toggle"
          class:active={findOpen}
          aria-label={context.t(
            'Find in message (Ctrl+F)',
            'Rechercher dans le message (Ctrl+F)',
            'In Nachricht suchen (Ctrl+F)',
            'Buscar en el mensaje (Ctrl+F)',
            'メッセージ内を検索（Ctrl+F）',
          )}
          aria-expanded={findOpen}
          onclick={toggleFind}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="10.5" cy="10.5" r="7" />
            <line x1="15.5" y1="15.5" x2="21" y2="21" />
          </svg>
        </button>
        <!-- Message zoom: − / % / +, the percentage resets. Hidden with the
             title bar's when Settings > Appearance turns the zoom control off
             (Ctrl+wheel still zooms). -->
        {#if appearancePrefs.zoomControl}
          <div class="msg-zoom">
            <button class="section-action zoom" disabled={msgZoom <= ZOOM_MIN} onclick={msgZoomOut}
              >−</button
            >
            <button class="section-action zoom pct" onclick={msgZoomReset}
              >{Math.round(msgZoom * 100)}%</button
            >
            <button class="section-action zoom" disabled={msgZoom >= ZOOM_MAX} onclick={msgZoomIn}
              >+</button
            >
          </div>
        {/if}
        <!-- The parent's extra header buttons (mail: font toggle, continue/
             reply/forward/spam/delete; feeds: source + open-original). -->
        {@render actions?.()}
      </div>
    </header>
    <div class="read-meta">
      {@render meta?.()}
    </div>
    {#if findOpen}
      <div class="search-bar find-bar">
        <svg
          class="search-lead"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <circle cx="10.5" cy="10.5" r="7" />
          <line x1="15.5" y1="15.5" x2="21" y2="21" />
        </svg>
        <input
          bind:this={findInput}
          class="search-input"
          type="text"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder={context.t(
            'Find in message',
            'Rechercher dans le message',
            'In Nachricht suchen',
            'Buscar en el mensaje',
            'メッセージ内を検索',
          )}
          bind:value={findQuery}
          oninput={onFindInput}
          onkeydown={onFindKeydown}
        />
        {#if findTerm !== ''}
          <span class="search-count" class:no-hit={bodyMatches === 0}>
            {matchesText}
          </span>
        {/if}
        <button
          class="icon-btn search-close"
          use:tip={context.t(
            'Close find',
            'Fermer la recherche',
            'Suchleiste schließen',
            'Cerrar la búsqueda',
            '検索を閉じる',
          )}
          aria-label={context.t(
            'Close find',
            'Fermer la recherche',
            'Suchleiste schließen',
            'Cerrar la búsqueda',
            '検索を閉じる',
          )}
          onclick={closeFind}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <line x1="6" y1="6" x2="18" y2="18" />
            <line x1="6" y1="18" x2="18" y2="6" />
          </svg>
        </button>
      </div>
    {/if}
    <!-- The body is the shared MessageFrame (sandboxed HTML frame +
         remote-image handling + find highlighting + zoom). bind:this keeps the
         scroll container, reported to the parent through onbodyel for its
         Ctrl+wheel hit-test. -->
    <div class="body-wrap">
      <div class="section-body" bind:this={bodyEl}>
        <MessageFrame
          {html}
          {text}
          {loading}
          {error}
          {remoteAllowed}
          {remoteBlocked}
          {forceDefaultFont}
          {fontName}
          term={bodyTerm}
          zoom={msgZoom}
          {frameKey}
          onmatches={(n) => (bodyMatches = n)}
          {onRequestAllowRemote}
        />
      </div>
      {#if hoverUrl}
        <div class="link-status">{hoverUrl}</div>
      {/if}
    </div>
    {#if footer}
      <div class="read-foot">
        {@render footer()}
      </div>
    {/if}
  {:else}
    <div
      class="section-body"
      style="display: flex"
      role="presentation"
      oncontextmenu={onemptycontextmenu}
    >
      <p class="read-empty">{emptyText}</p>
    </div>
  {/if}
</div>

{#if tips.current}
  {@const tip = tips.current}
  {#key tip}
    <Tooltip text={tip.text} anchor={tip.anchor} row={tip.row} onclose={tips.close} />
  {/key}
{/if}

<style lang="scss">
  // The reading pane fills the space under the list. All of this chrome CSS is
  // the single source of truth (mail + feeds both use this component); the
  // parents keep only their own list-pane and snippet-content styles.
  .pane-read {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--color-bg);
    color: var(--color-text);
    position: relative;
  }

  .section-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }

  // The body + the link status bar. The status bar is pinned to THIS box's
  // bottom (not the pane's), so it sits just above the footer bar instead of
  // covering it.
  .body-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    position: relative;
  }

  // The optional footer bar under the body (mail: the attachments pill). Its
  // CHILDREN come from the parent's `footer` snippet. Kept slim, but set off
  // from the message: a pale wash of the attachment blue and a blue top rule,
  // so it reads as its own strip.
  .read-foot {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 10px;
    position: relative;
    background: color-mix(in srgb, var(--color-attach) 10%, var(--color-bg));
    border-top: 1px solid color-mix(in srgb, var(--color-attach) 55%, var(--color-bg));
  }

  // Browser-style status bar: the URL of the hovered link, bottom-left, over
  // the body. Ignores the pointer so it never steals a hover or a click from
  // the message underneath.
  .link-status {
    position: absolute;
    left: 0;
    bottom: 0;
    max-width: 70%;
    padding: 2px 8px;
    font-size: 0.75rem;
    line-height: 1.4;
    color: var(--color-text);
    background: var(--color-surface);
    border: 1px solid var(--color-border-strong);
    border-left: 0;
    border-bottom: 0;
    border-top-right-radius: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: none;
    z-index: 2;
  }

  // Section title bars (here: the reading-pane subject header).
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

  // A tighter variant of `.section-head` for the reading pane; out-specify
  // `.section-head` (it appears earlier) so the compaction wins.
  .section-head.read-head {
    padding: 1px 8px 4px 8px;
  }

  // The reading pane's own controls (the zoom cluster) get the compact padding.
  .read-head .section-action {
    padding: 1px 6px;
  }

  // The subject = the reading pane's title; truncates rather than wrapping so a
  // long subject never pushes the action buttons off the row.
  .section-title.read-subject {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 0.92rem;
    line-height: 1.2;
  }

  // Groups the header's action controls on the right.
  .head-actions {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
  }

  // The parent's `actions` snippet renders `.section-action` buttons in the
  // PARENT's scope, so this component's `.read-head .section-action` (scoped)
  // cannot reach them - give them the same compact padding with :global.
  .head-actions :global(.section-action) {
    padding: 1px 6px;
  }

  // Small, quiet section-bar button (this component's own zoom buttons; the
  // parent styles its own snippet buttons with its copy of this class).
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

  // Icon-only square button (the find toggle, the clear ✕).
  .icon-btn {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;

    svg {
      width: 15px;
      height: 15px;
    }

    &:hover {
      background: var(--color-hover);
      color: var(--color-text);
    }

    // Find bar open: the message-font toggle's "on" look (blue bold glyph +
    // blue border).
    &.active {
      background: var(--color-hover);
      color: var(--color-action);
      border-color: var(--color-action);

      svg {
        stroke-width: 3;
      }
    }
  }

  // The find toggle sits beside the text buttons and the message-font toggle,
  // so it takes their ~20px height (a tighter box around the glyph) rather than
  // the 24px icon square. Its glyph is always bold, selected or not.
  .icon-btn.find-toggle {
    width: 20px;
    height: 20px;

    svg {
      width: 13px;
      height: 13px;
      stroke-width: 3;
    }
  }

  .icon-btn:not(.search-close):not(.active) {
    color: var(--color-text-muted);

    &:hover {
      background: transparent;
      color: var(--color-heading);
      border-color: var(--color-border-strong);
    }
  }

  // Message-zoom cluster: − / % / +.
  .msg-zoom {
    display: flex;
    align-items: stretch;
    gap: 2px;
    margin-right: 4px;

    .zoom {
      min-width: 20px;
      padding: 1px 4px;
      text-align: center;

      &.pct {
        min-width: 38px;
        font-variant-numeric: tabular-nums;
        color: var(--color-text);
      }

      &:disabled {
        opacity: 0.35;
        cursor: default;
      }
    }
  }

  // The meta row container. Its CHILDREN come from the parent's `meta` snippet
  // (styled by the parent), so only the container is styled here.
  .read-meta {
    display: flex;
    align-items: baseline;
    gap: 16px;
    padding: 4px 12px 4px 8px;
    border-bottom: 1px solid var(--color-border);
    font-size: 0.8rem;
    overflow: hidden;
  }

  // The revealed find row: a recessed channel with soft inset shadows, sitting
  // between the meta row and the body.
  .search-bar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 8px;
    background: var(--color-surface);
    box-shadow:
      inset 0 3px 3px -3px rgba(0, 0, 0, 0.8),
      inset 0 -3px 3px -3px rgba(0, 0, 0, 0.8);
  }

  .find-bar {
    margin-top: 2px;
  }

  .search-lead {
    flex: none;
    width: 14px;
    height: 14px;
    color: var(--color-text-muted);
  }

  .search-input {
    flex: 1;
    min-width: 0;
    padding: 3px 6px;
    font: inherit;
    font-size: 0.8rem;
    background:
      linear-gradient(var(--color-search-active), var(--color-search-active)), var(--color-field-bg);
    color: var(--color-field-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 4px;
    outline: none;

    &::placeholder {
      color: var(--color-field-placeholder);
    }

    &:focus {
      border-color: var(--color-primary-dark);
    }
  }

  .search-count {
    flex: none;
    font-size: 0.72rem;
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .search-count.no-hit {
    color: var(--color-error);
  }

  .search-close svg {
    width: 13px;
    height: 13px;
  }

  .read-empty {
    margin: auto;
    padding: 12px;
    font-size: 0.85rem;
    color: var(--color-text-muted);
  }
</style>
