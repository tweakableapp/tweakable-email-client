<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
ContextMenu.svelte - the app's menu look, in one place: an invisible backdrop
that catches the next click (or right-click) anywhere and closes the menu, and
the menu itself - at the pointer (`x` / `y`, a right-click menu) or `below` its
parent (a dropdown under a button). The items are the caller's snippet: `<button
role="menuitem">`s, `<div class="ctx-sep">` separators, a `.ctx-shortcut` row
with its `.ctx-key` hint, `.ctx-heading` section titles - styled here.

Both kinds are moved to the end of <body> (portal.ts), out of their host's
styles and of its clipping (a dropdown inside the .eml viewer was cut by the
modal's `overflow: hidden`). A `below` menu is placed under the element it was
written in: aligned on its left edge, or on its right one when it would spill
off the window, and scrolling when taller than the room left below it. `layer`
lifts it above what it opens over: `viewer` = the .eml viewer, `settings` = the
Settings dialog.
=============================================================================-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { portal } from './portal';

  const context = getAppContext();

  const {
    x = 0,
    y = 0,
    below = false,
    layer = 'page',
    onclose,
    children,
  }: {
    x?: number;
    y?: number;
    below?: boolean;
    layer?: 'page' | 'viewer' | 'settings';
    onclose: () => void;
    children: Snippet;
  } = $props();

  /**
   * The gap kept between a dropdown and its button, and between it and the
   * window's edges.
   */
  const GAP = 4;
  const EDGE = 8;

  /**
   * Svelte action of the menu: a `below` dropdown is measured against the
   * element it was written in (its button's wrapper), then moved to <body> and
   * fixed under it; a menu at the pointer is only moved (its `left` / `top`
   * come from `x` / `y`).
   */
  function place(node: HTMLElement, dropdown: boolean) {
    const anchor = dropdown ? node.parentElement?.getBoundingClientRect() : undefined;
    const moved = portal(node);
    if (anchor) {
      const width = node.offsetWidth;
      const spills = anchor.left + width > window.innerWidth - EDGE;
      const left = spills ? Math.max(EDGE, anchor.right - width) : anchor.left;
      const top = anchor.bottom + GAP;
      node.style.left = `${left}px`;
      node.style.top = `${top}px`;
      node.style.maxHeight = `${Math.max(120, window.innerHeight - top - EDGE)}px`;
    }
    return moved;
  }
</script>

<div
  class="ctx-backdrop"
  use:portal
  class:over-viewer={layer === 'viewer'}
  class:over-settings={layer === 'settings'}
  role="button"
  tabindex="-1"
  aria-label={context.t(
    'Close the menu',
    'Fermer le menu',
    'Menü schließen',
    'Cerrar el menú',
    'メニューを閉じる',
  )}
  onclick={onclose}
  oncontextmenu={(e) => {
    e.preventDefault();
    onclose();
  }}
  onkeydown={() => {}}
></div>
<div
  class="ctx-menu"
  use:place={below}
  class:below
  class:over-viewer={layer === 'viewer'}
  class:over-settings={layer === 'settings'}
  role="menu"
  style={below ? undefined : `left: ${x}px; top: ${y}px`}
>
  {@render children()}
</div>

<style lang="scss">
  .ctx-backdrop {
    position: fixed;
    inset: 0;
    z-index: 120;

    &.over-viewer {
      z-index: 250;
    }

    &.over-settings {
      z-index: 1200;
    }
  }

  .ctx-menu {
    position: fixed;
    z-index: 121;
    min-width: 140px;
    display: flex;
    flex-direction: column;
    padding: 4px;
    // The popover surface - see --color-menu-* in app.scss.
    background: var(--color-menu-bg);
    border: 1px solid var(--color-menu-border);
    border-radius: 6px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);

    &.over-viewer {
      z-index: 251;
    }

    &.over-settings {
      z-index: 1201;
    }

    // A dropdown under its button (placed by `place`, which also caps its
    // height), scrolling when long.
    &.below {
      min-width: 170px;
      overflow-y: auto;
    }

    :global(button) {
      justify-content: flex-start;
      padding: 0.35rem 0.6rem;
      background: transparent;
      color: var(--color-menu-text);
      border: 0;
      border-radius: 4px;
      font-size: 0.85rem;
      font-weight: 400;
      text-align: left;
    }

    :global(button:hover:not(:disabled)) {
      background: var(--color-menu-hover);
      color: var(--color-menu-hover-text);
    }

    :global(.ctx-sep) {
      height: 1px;
      margin: 4px 6px;
      background: var(--color-menu-border);
    }

    :global(.ctx-shortcut) {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 1.5rem;
    }

    :global(.ctx-key) {
      font-size: 0.75rem;
      opacity: 0.6;
    }

    :global(.ctx-heading) {
      padding: 0.4rem 0.6rem 0.2rem;
      font-size: 0.72rem;
      font-weight: 600;
      color: var(--color-text-muted);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    :global(.ctx-heading:not(:first-child)) {
      margin-top: 4px;
      border-top: 1px solid var(--color-menu-border);
    }
  }
</style>
