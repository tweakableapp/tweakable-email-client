<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // Tooltip.svelte - a bubble with a text and an arrow, popped next to an
  // element: a subject or a sender cut by an ellipsis in the message list
  // (MessageList.svelte), or the open message's subject (ReadingPane.svelte);
  // hoverTip.svelte.ts decides when it shows. The buttons' tooltip is another
  // one (tooltip.ts, at the pointer).
  //
  // - Above `row` (the element it belongs to, e.g. the whole track row), its
  //   arrow pointing at the visible part of `anchor`'s text; below the row
  //   when there is no room above it in the window. Kept inside the window
  //   sideways.
  // - The text wraps on several lines: the bubble has a max width.
  // - It looks like the app's menus (ContextMenu.svelte): the page's
  //   background, a border, a soft shadow (softer colors in the dark theme).
  //   It fades in, gliding a few pixels away from the row (only fades with
  //   reduced motion), and fades out.
  // - It closes (`onclose`) on any press, wheel, scroll, resize or when the
  //   window loses the focus: what it points at may have moved.
  //============================================================================

  import { onMount, tick } from 'svelte';
  import { fade } from 'svelte/transition';

  interface Props {
    /**
     * What the bubble says (plain text, never HTML).
     */
    text: string;
    /**
     * The element whose text it is about: the arrow points at its text.
     */
    anchor: HTMLElement;
    /**
     * The element it pops above (or below): `anchor` itself, or a wider one
     * around it, so the bubble does not cover the line it is about.
     */
    row?: HTMLElement;
    /**
     * The zoom of the content it is about (1 = 100%): the text follows it.
     */
    scale?: number;
    onclose: () => void;
  }
  const { text, anchor, row = anchor, scale = 1, onclose }: Props = $props();

  /**
   * The room between the row and the bubble (the arrow stands in it), and the
   * least room kept between the bubble and the window's edges, in px.
   */
  const GAP = 9;
  const MARGIN = 6;

  let el: HTMLElement | undefined = $state();
  let left = $state(0);
  let top = $state(0);
  /**
   * Where the arrow is, from the bubble's left edge, in px.
   */
  let arrowX = $state(0);
  let below = $state(false);
  /**
   * Measured and placed: until then it is laid out, invisible, to get its size.
   */
  let placed = $state(false);

  /**
   * The visible part of the anchor's text, horizontally: the text's own box
   * (a short title does not fill its column), cut to the anchor's (a long one
   * is cut by an ellipsis).
   */
  function textSpan() {
    const box = anchor.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(anchor);
    const textBox = range.getBoundingClientRect();
    const from = Math.max(box.left, textBox.left);
    const to = Math.min(box.right, textBox.right);
    return to > from ? { from, to } : { from: box.left, to: box.right };
  }

  function place() {
    if (!el) return;
    const size = el.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    const { from, to } = textSpan();
    const center = (from + to) / 2;
    below = rowBox.top - GAP - size.height < MARGIN;
    top = below ? rowBox.bottom + GAP : rowBox.top - GAP - size.height;
    const maxLeft = Math.max(MARGIN, window.innerWidth - size.width - MARGIN);
    left = Math.min(maxLeft, Math.max(MARGIN, center - size.width / 2));
    // The arrow stays off the rounded corners.
    arrowX = Math.min(size.width - 12, Math.max(12, center - left));
    placed = true;
  }

  onMount(() => {
    void tick().then(place);
    const close = () => onclose();
    const events: [EventTarget, string][] = [
      [document, 'pointerdown'],
      [document, 'wheel'],
      [document, 'scroll'],
      [window, 'resize'],
      [window, 'blur'],
    ];
    for (const [target, type] of events) {
      target.addEventListener(type, close, { capture: true, passive: true });
    }
    return () => {
      for (const [target, type] of events) target.removeEventListener(type, close, true);
    };
  });
</script>

<div
  class="tooltip"
  class:placed
  class:below
  class:pop={placed}
  role="tooltip"
  aria-hidden="true"
  style:left="{left}px"
  style:top="{top}px"
  style:--arrow-x="{arrowX}px"
  style:--scale={scale}
  bind:this={el}
  out:fade|global={{ duration: 100 }}
>
  {text}
</div>

<style>
  /*
   * Like the app's menus: the page's background and text, a border, rounded,
   * with a soft shadow - in the dark theme, a softer gray bubble with dimmer
   * text, so it does not glare. Above the page and its menus, never in the
   * pointer's way.
   */
  .tooltip {
    --tip-bg: var(--bg);
    --tip-text: var(--text);
    --tip-border: var(--border-strong);
    position: fixed;
    z-index: 1200;
    box-sizing: border-box;
    max-width: min(calc(340px * var(--scale, 1)), calc(100vw - 12px));
    padding: calc(5px * var(--scale, 1)) calc(10px * var(--scale, 1));
    border-radius: var(--radius);
    border: 1px solid var(--tip-border);
    background: var(--tip-bg);
    color: var(--tip-text);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
    font-size: calc(0.82rem * var(--scale, 1));
    line-height: 1.35;
    white-space: normal;
    overflow-wrap: anywhere;
    pointer-events: none;
    visibility: hidden;
    /*
     * The way it comes from: up toward the row when above it, down when below.
     */
    --tip-from: 3px;
  }
  @media (prefers-color-scheme: dark) {
    .tooltip {
      --tip-bg: #22252c;
      --tip-text: #c4c4cb;
      --tip-border: #383d47;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    }
  }
  .tooltip.placed {
    visibility: visible;
  }
  .tooltip.below {
    --tip-from: -3px;
  }
  /*
   * The arrow: a small square turned on its corner, half out of the bubble's
   * bottom edge (its top edge when below), at --arrow-x, with the border on
   * its two outer sides only, so it joins the bubble's.
   */
  .tooltip::after {
    content: '';
    position: absolute;
    left: var(--arrow-x);
    bottom: -5px;
    width: 8px;
    height: 8px;
    margin-left: -5px;
    border: 1px solid var(--tip-border);
    border-top-color: transparent;
    border-left-color: transparent;
    background: inherit;
    transform: rotate(45deg);
  }
  .tooltip.below::after {
    bottom: auto;
    top: -5px;
    border-color: var(--tip-border);
    border-right-color: transparent;
    border-bottom-color: transparent;
  }
  /*
   * It shows by fading in while gliding a few pixels away from the row.
   */
  .tooltip.pop {
    animation: tooltip-in 0.16s ease-out;
  }
  @keyframes tooltip-in {
    from {
      opacity: 0;
      transform: translateY(var(--tip-from));
    }
    to {
      opacity: 1;
      transform: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .tooltip.pop {
      animation-name: tooltip-fade;
    }
  }
  @keyframes tooltip-fade {
    from {
      opacity: 0;
    }
  }
</style>
