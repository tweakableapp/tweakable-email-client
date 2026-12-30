<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
A small round glyph badge for the message header, used after an address to flag
extra info (a differing Reply-To after the sender, the full recipient list after
the first recipient).

  - click  -> a small popover opens with the value(s) in a selectable box
              (select the text to copy it)

No hover tooltip - the info is behind the click only. The "<label>: <value>"
string is still set as the button's aria-label for screen readers.
The popover closes on Escape, on a click outside it, or on toggling the badge.
Reusable: pass the glyph, the label, and the value.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import { listText } from '$lib/common/format';

  const context = getAppContext();

  /**
   * `value` may be a single string or a list (e.g. all recipients). `glyph` is
   * a text character; pass `icon="users"` instead to render the built-in users
   * SVG. Exactly one of glyph/icon is used.
   */
  const {
    glyph = '',
    icon,
    label,
    value,
  }: {
    glyph?: string;
    icon?: 'users';
    label: string;
    value: string | string[];
  } = $props();

  const items = $derived(Array.isArray(value) ? value : [value]);
  /**
   * The button's "<label>: <values>" for screen readers, written the
   * language's way.
   */
  const ariaLabel = $derived.by(() => {
    const values = listText(context, items);
    return context.t(
      `${label}: ${values}`,
      `${label} : ${values}`,
      `${label}: ${values}`,
      `${label}: ${values}`,
      `${label}：${values}`,
    );
  });

  /**
   * fallback for the right-edge clamp, before the popover is measured
   */
  const POP_WIDTH = 340;

  let open = $state(false);
  let rootEl: HTMLElement;
  let btnEl: HTMLElement;
  let popEl: HTMLElement | undefined = $state();
  /**
   * The popover is `position: fixed` (so no `overflow:hidden` ancestor - e.g.
   * the meta row - can clip it); these are its viewport coordinates, measured
   * from the badge each time it opens.
   */
  let popTop = $state(0);
  let popLeft = $state(0);

  /**
   * The popover sizes itself to its widest value (`width: max-content`), so its
   * width is only known once it is in the DOM - measure it when it is there,
   * and fall back to the max-width for the very first (pre-render) placement.
   */
  function position() {
    if (!btnEl) return;
    const r = btnEl.getBoundingClientRect();
    const w = popEl ? popEl.offsetWidth : POP_WIDTH;
    popTop = r.bottom + 5;
    // Keep it on-screen: don't let the right edge spill past the viewport.
    popLeft = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
  }

  function toggle() {
    open = !open;
    if (open) position();
  }

  // While open, close on Escape or a pointerdown outside the badge/popover, and
  // keep it anchored to the badge if the window resizes.
  $effect(() => {
    if (!open) return;
    // Runs after the popover is rendered, so this pass clamps against its real
    // width rather than the fallback.
    position();
    const onDown = (e: PointerEvent) => {
      if (rootEl && !rootEl.contains(e.target as Node)) open = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') open = false;
    };
    const onResize = () => position();
    // A click inside the reading-pane HTML body (a sandboxed <iframe>) does NOT
    // deliver a pointerdown to this window - focus just moves into the frame,
    // which fires `blur` here. Close on that too, so clicking the message body
    // (or switching away) dismisses the popover like any other outside click.
    const onBlur = () => (open = false);
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onBlur);
    };
  });
</script>

<span class="badge-wrap" bind:this={rootEl}>
  <button
    class="badge"
    class:open
    type="button"
    bind:this={btnEl}
    aria-label={ariaLabel}
    onclick={toggle}
  >
    {#if icon === 'users'}
      <!-- Users icon: inline SVG (no external assets). -->
      <svg
        class="svg-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        role="img"
        aria-hidden="true"
      >
        <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
        <path d="M16 3.13a4 4 0 0 1 0 7.75" />
      </svg>
    {:else}
      <span class="glyph" aria-hidden="true">{glyph}</span>
    {/if}
  </button>
  {#if open}
    <div
      class="pop"
      role="dialog"
      aria-label={label}
      bind:this={popEl}
      style="top: {popTop}px; left: {popLeft}px"
    >
      <div class="pop-label">{label}</div>
      {#each items as item (item)}
        <div class="pop-value">{item}</div>
      {/each}
    </div>
  {/if}
</span>

<style lang="scss">
  .badge-wrap {
    position: relative;
    display: inline-flex;
    flex: none;
    align-self: center;
  }

  // Round badge. Resets the loud global button style back to a quiet chip.
  .badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: var(--color-surface-alt);
    color: var(--color-text-muted);
    cursor: pointer;
    transition:
      background 0.12s ease,
      color 0.12s ease;
  }

  .badge:hover,
  .badge.open {
    background: var(--color-border-strong);
    color: var(--color-heading);
  }

  .glyph {
    font-size: 13px;
    line-height: 1;
  }

  .svg-icon {
    width: 12px;
    height: 12px;
    display: block;
  }

  // The click popover. Fixed-positioned (coords set inline from the badge rect)
  // so no `overflow:hidden` ancestor - like the meta row - can clip it.
  // It grows to fit the widest value (`max-content`) up to a cap, and past that
  // cap scrolls horizontally - an address is never wrapped or cut off, since a
  // half-shown address is worse than useless. A slimmer scrollbar than the app
  // default, this being a small box.
  .pop {
    position: fixed;
    z-index: 100;
    width: max-content;
    min-width: 200px;
    max-width: min(560px, calc(100vw - 16px));
    padding: 8px 9px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    overflow-x: auto;
    background: var(--color-bg);
    border: 1px solid var(--color-border-strong);
    border-radius: 6px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    --scrollbar-size: 9px;
    --scrollbar-thumb-min: 24px;
  }

  .pop-label {
    font-size: 0.66rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--color-text-muted);
  }

  // One value per line, kept whole (the popover scrolls if it does not fit).
  .pop-value {
    font-size: 0.82rem;
    color: var(--color-text);
    white-space: nowrap;
    // Keep its intrinsic width inside the scroll box - a flex item would
    // otherwise shrink to the visible width and defeat the scrolling.
    flex: none;
    width: max-content;
    user-select: text;
  }
</style>
