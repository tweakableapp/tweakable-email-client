<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The shared message-list TABLE: the sortable, column-resizable header + the
  // rows. The mail list (+page.svelte) and the feeds list (FeedsView.svelte)
  // are the same widget (same columns, sort behaviour, resize, look). Purely
  // presentational: it renders `rows` in the given order and reports clicks /
  // sort / resize back out - the parent owns the data, the selection and what a
  // click does. Columns: attachment / subject / sender / date (an unread row is
  // shown bold). For feeds the attachment column is simply always empty. A
  // subject or a sender cut by the ellipsis shows whole in a tooltip once the
  // pointer rests 500 ms on it (Tooltip.svelte).
  //============================================================================

  import { untrack } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { tip } from '$lib/client/tooltip';
  import { COL_LIMITS, type ListRow, type SortKey } from '$lib/client/messageList';
  import Tooltip from '$lib/client/Tooltip.svelte';
  import { HoverTip } from '$lib/client/hoverTip.svelte';

  const context = getAppContext();

  const {
    rows,
    sortKey = null,
    sortAsc = true,
    // The column widths are owned (and persisted) by the parent; the resize
    // handles here report each new pair through `onwidths`.
    senderW = 180,
    dateW = 130,
    selectedId = null,
    // The row a context menu is open on (outlined, distinct from the
    // selection).
    ctxTargetId = null,
    // Header label for the sender column. Defaults to "Sender"; the mail list
    // passes "To" in the Sent/Drafts views, where the recipient is the party of
    // interest and the row's `sender` field carries the recipient instead.
    senderLabel = '',
    emptyText = '',
    formatDate = (secs: number) => String(secs),
    onsort = (_key: SortKey) => {},
    onselect = (_id: number) => {},
    oncontextmenu = (_e: MouseEvent, _id: number) => {},
    onwidths = (_senderW: number, _dateW: number) => {},
  }: {
    rows: ListRow[];
    sortKey?: SortKey | null;
    sortAsc?: boolean;
    senderW?: number;
    dateW?: number;
    selectedId?: number | null;
    ctxTargetId?: number | null;
    senderLabel?: string;
    emptyText?: string;
    formatDate?: (secs: number) => string;
    onsort?: (key: SortKey) => void;
    onselect?: (id: number) => void;
    oncontextmenu?: (e: MouseEvent, id: number) => void;
    onwidths?: (senderW: number, dateW: number) => void;
  } = $props();

  /**
   * A subject or a sender cut by the ellipsis shows whole in a tooltip
   * (Tooltip.svelte) once the pointer rests on it; it closes when the rows
   * change (a sort, a new message, a row clicked turning read) and shows
   * again after the delay if the pointer still rests on the same text.
   */
  const tips = new HoverTip();
  $effect(() => {
    void rows;
    untrack(tips.refresh);
  });

  /**
   * A header click sorts by that column - unless it landed on the column's
   * resize handle (which sits inside the header button), where it only ends a
   * drag.
   */
  function sortFrom(e: MouseEvent, key: SortKey) {
    if ((e.target as Element | null)?.closest('.col-resize')) return;
    onsort(key);
  }

  /**
   * The Subject/Sender divider. Subject is the flexible column, so this trades
   * width between Subject and Sender: only `senderW` changes and Subject soaks
   * up the difference. Dragging right shrinks Sender (Subject grows).
   */
  function resizeSubjectSender(e: PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startVal = senderW;
    const [min, max] = COL_LIMITS.senderW;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      onwidths(Math.min(max, Math.max(min, startVal - (ev.clientX - startX))), dateW);
    };
    const up = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  /**
   * The Sender/Date divider: trades width between Sender and Date ONLY, leaving
   * Subject untouched. The drag delta is clamped so BOTH columns stay within
   * their limits together - if either would hit its limit, neither moves
   * further, so Subject never absorbs any slack.
   */
  function resizeSenderDate(e: PointerEvent) {
    e.preventDefault();
    const startX = e.clientX;
    const startSender = senderW;
    const startDate = dateW;
    const [sMin, sMax] = COL_LIMITS.senderW;
    const [dMin, dMax] = COL_LIMITS.dateW;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      // Sender = start + dx, Date = start - dx. Keep both in range.
      const lo = Math.max(sMin - startSender, startDate - dMax);
      const hi = Math.min(sMax - startSender, startDate - dMin);
      const dx = Math.min(hi, Math.max(lo, ev.clientX - startX));
      onwidths(startSender + dx, startDate - dx);
    };
    const up = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }
</script>

<div class="msg-table" style="--sender-w: {senderW}px; --date-w: {dateW}px">
  <div class="msg-head">
    <button
      class="col-head col-attach"
      use:tip={context.t(
        'Attachments',
        'Pièces jointes',
        'Anhänge',
        'Archivos adjuntos',
        '添付ファイル',
      )}
      aria-label={context.t(
        'Attachments',
        'Pièces jointes',
        'Anhänge',
        'Archivos adjuntos',
        '添付ファイル',
      )}
      onclick={() => onsort('attachments')}
    ></button>
    <button class="col-head" onclick={(e) => sortFrom(e, 'subject')}>
      <span class="col-label">{context.t('Subject', 'Objet', 'Betreff', 'Asunto', '件名')}</span>
      {#if sortKey === 'subject'}
        <span
          class="sort-ind"
          class:desc={!sortAsc}
          role="img"
          aria-label={sortAsc
            ? context.t(
                'sorted ascending',
                'tri croissant',
                'aufsteigend sortiert',
                'orden ascendente',
                '昇順で並べ替え済み',
              )
            : context.t(
                'sorted descending',
                'tri décroissant',
                'absteigend sortiert',
                'orden descendente',
                '降順で並べ替え済み',
              )}
        ></span>
      {/if}
      <span
        class="col-resize"
        use:tip={context.t(
          'Drag to resize column',
          'Glisser pour redimensionner la colonne',
          'Ziehen, um die Spaltenbreite zu ändern',
          'Arrastra para cambiar el tamaño de la columna',
          'ドラッグして列のサイズを変更',
        )}
        role="separator"
        aria-orientation="vertical"
        onpointerdown={(e) => resizeSubjectSender(e)}
      ></span>
    </button>
    <button class="col-head" onclick={(e) => sortFrom(e, 'sender')}>
      <span class="col-label"
        >{senderLabel || context.t('Sender', 'Expéditeur', 'Absender', 'Remitente', '差出人')}</span
      >
      {#if sortKey === 'sender'}
        <span
          class="sort-ind"
          class:desc={!sortAsc}
          role="img"
          aria-label={sortAsc
            ? context.t(
                'sorted ascending',
                'tri croissant',
                'aufsteigend sortiert',
                'orden ascendente',
                '昇順で並べ替え済み',
              )
            : context.t(
                'sorted descending',
                'tri décroissant',
                'absteigend sortiert',
                'orden descendente',
                '降順で並べ替え済み',
              )}
        ></span>
      {/if}
      <span
        class="col-resize"
        use:tip={context.t(
          'Drag to resize column',
          'Glisser pour redimensionner la colonne',
          'Ziehen, um die Spaltenbreite zu ändern',
          'Arrastra para cambiar el tamaño de la columna',
          'ドラッグして列のサイズを変更',
        )}
        role="separator"
        aria-orientation="vertical"
        onpointerdown={(e) => resizeSenderDate(e)}
      ></span>
    </button>
    <button class="col-head" onclick={() => onsort('date')}>
      <span class="col-label">{context.t('Date', 'Date', 'Datum', 'Fecha', '日付')}</span>
      {#if sortKey === 'date'}
        <span
          class="sort-ind"
          class:desc={!sortAsc}
          role="img"
          aria-label={sortAsc
            ? context.t(
                'sorted ascending',
                'tri croissant',
                'aufsteigend sortiert',
                'orden ascendente',
                '昇順で並べ替え済み',
              )
            : context.t(
                'sorted descending',
                'tri décroissant',
                'absteigend sortiert',
                'orden descendente',
                '降順で並べ替え済み',
              )}
        ></span>
      {/if}
    </button>
  </div>
  {#if rows.length === 0}
    <p class="list-empty">{emptyText}</p>
  {:else}
    <ul class="msg-list">
      {#each rows as row (row.id)}
        <li>
          <button
            class="msg-row"
            class:selected={selectedId === row.id}
            class:unread={row.unread}
            class:ctx-target={ctxTargetId === row.id}
            onclick={() => onselect(row.id)}
            oncontextmenu={(e) => oncontextmenu(e, row.id)}
          >
            <span class="cell-attach">
              {#if row.hasAttachment}
                <!-- Paperclip: an inline SVG, so no external asset. -->
                <svg
                  class="attach-clip"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  role="img"
                  aria-label={context.t(
                    'Attachments',
                    'Pièces jointes',
                    'Anhänge',
                    'Archivos adjuntos',
                    '添付ファイル',
                  )}
                >
                  <path
                    d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
                  />
                </svg>
              {/if}
            </span>
            <span class="cell cell-subject" {@attach tips.on(() => row.subject, '.msg-row')}>
              {row.subject}
            </span>
            <span class="cell cell-sender" {@attach tips.on(() => row.sender, '.msg-row')}>
              {row.sender}
            </span>
            <span class="cell cell-date">{row.date > 0 ? formatDate(row.date) : ''}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if tips.current}
  {@const tip = tips.current}
  {#key tip}
    <Tooltip text={tip.text} anchor={tip.anchor} row={tip.row} onclose={tips.close} />
  {/key}
{/if}

<style lang="scss">
  // Message list = a lightweight table. The header row and every row share the
  // SAME `grid-template-columns` (the `--sender-w` / `--date-w` CSS vars set on
  // `.msg-table`), so a column resize moves the header divider and every row's
  // cell together. Subject is `minmax(0, 1fr)` = the flexible remainder that
  // soaks up whatever the sender/date columns give up. A fixed narrow leading
  // column holds the attachment indicator; the date is the trailing column.
  // There is no read/unread column: an unread row is bold, and the mail list
  // header has an unread-only filter.
  .msg-table {
    --grid: 16px minmax(0, 1fr) var(--sender-w) var(--date-w);
  }

  // Header row: sticky so it stays put while the list scrolls under it.
  .msg-head {
    position: sticky;
    top: 0;
    z-index: 1;
    display: grid;
    grid-template-columns: var(--grid);
    background: var(--color-surface);
    border-bottom: 1px solid var(--color-border);
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--color-text-muted);
    text-transform: uppercase;
  }

  // A header cell - a button (clicking it sorts by that column). Resets the
  // loud global button style back to a plain header label. `position: relative`
  // anchors its resize handle on the cell's right edge (the boundary with the
  // next column).
  .col-head {
    position: relative;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    min-width: 0;
    background: transparent;
    border: 0;
    border-radius: 0;
    font: inherit;
    color: inherit;
    text-align: left;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
    }
  }

  .col-label {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  // The sort-direction arrow, shown only on the sorted column. A CSS triangle
  // (0x0 box with coloured borders) so it centres exactly on the label. Default
  // points up (ascending); `.desc` flips it down.
  .sort-ind {
    flex: none;
    width: 0;
    height: 0;
    border-left: 4px solid transparent;
    border-right: 4px solid transparent;
    border-bottom: 5px solid var(--color-text-muted);
  }

  .sort-ind.desc {
    border-bottom: 0;
    border-top: 5px solid var(--color-text-muted);
  }

  // The draggable boundary between two columns: an 8px hit area straddling the
  // cell edge, with a centered 1px line that brightens on hover.
  .col-resize {
    position: absolute;
    top: 0;
    right: -4px;
    width: 8px;
    height: 100%;
    cursor: ew-resize;
    z-index: 2;
    touch-action: none;

    &::before {
      content: '';
      position: absolute;
      top: 3px;
      bottom: 3px;
      left: 50%;
      transform: translateX(-50%);
      width: 1px;
      background: var(--color-border-strong);
      transition: background 0.12s ease;
    }

    &:hover::before,
    &:active::before {
      width: 2px;
      background: var(--color-primary-dark);
    }
  }

  .msg-list {
    margin: 0;
    // Extra bottom padding so the last row isn't flush against the divider bar.
    padding: 0 0 6px;
    list-style: none;
  }

  .msg-row {
    display: grid;
    grid-template-columns: var(--grid);
    width: 100%;
    padding: 0;
    background: transparent;
    border: 0;
    border-radius: 0;
    color: var(--color-text);
    font: inherit;
    text-align: left;

    &:hover {
      background: var(--color-hover);
    }

    // Selected row: a pale greyish-blue wash with dark text
    // (--color-select-active), kept muted so it never reads as an action-blue
    // button. Every cell - including the normally-muted
    // sender/date/attachment - takes the same dark tone so the row reads as one
    // block.
    &.selected,
    &.selected:hover {
      background: var(--color-select-active);
      .cell,
      .cell-sender,
      .cell-date,
      .cell-attach,
      .attach-clip {
        color: var(--color-select-active-text);
      }
    }

    // An unread row: every cell bold.
    &.unread .cell {
      font-weight: 700;
    }

    // The row a right-click menu is open on (not the selected row) - an inset
    // outline, which changes no layout.
    &.ctx-target {
      outline: 1px solid var(--color-border-strong);
      outline-offset: -1px;
    }
  }

  .col-attach {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 3px 0 3px 3px;
  }

  .cell-attach {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1px 0 1px 3px;
  }

  .attach-clip {
    width: 9px;
    height: 9px;
    display: block;
    color: var(--color-text-muted);
  }

  // A cell: one line, ellipsised so a long value never breaks the grid.
  .cell {
    padding: 1px 8px;
    min-width: 0;
    font-size: 0.85rem;
    line-height: 1.5;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cell-sender {
    color: var(--color-text);
  }

  // No left padding on the subject cell (its left neighbour, the attachment
  // column, already provides the gap).
  .cell-subject {
    padding-left: 0;
  }

  // Date is the trailing column: it keeps the normal cell padding on both
  // sides.
  .cell-date {
    color: var(--color-text-muted);
  }

  .list-empty {
    margin: 8px 12px;
    font-size: 0.8rem;
    color: var(--color-text-muted);
  }
</style>
