<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
A per-sender grain chooser, shared by "Allow images" and "Not spam": when a
decision can apply at more than one grain - just this exact address, or a whole
domain (for senders that vary the local part, e.g. no-reply-<id>@example.com) -
the caller opens this modal so the user picks the grain. `title`/`intro` label
it for the specific action. Domain grains are omitted for shared providers
(Gmail etc.) upstream, so a one-option case never reaches here (the caller acts
outright).

Purely a picker: it stores nothing itself. The parent passes the options and
gets the chosen key back through `onchoose`. Closes by ✕ / Esc / picking a row -
not by clicking the backdrop, like the other modals.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';

  const context = getAppContext();

  type Option = { key: string; primary: string; desc: string };
  const {
    options,
    onchoose,
    onclose,
    title,
    intro,
  }: {
    options: Option[];
    onchoose: (key: string) => void;
    onclose: () => void;
    title: string;
    intro: string;
  } = $props();

  // Esc closes; there is deliberately no outside-click handler.
  $effect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onclose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
</script>

<!-- Backdrop covers the screen but does NOT close on click. -->
<div class="overlay">
  <div class="modal" role="dialog" aria-modal="true" aria-label={title}>
    <header class="modal-head">
      <h3 class="modal-title">{title}</h3>
      <button
        class="modal-close"
        type="button"
        onclick={onclose}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </header>

    <div class="opt-body">
      <p class="opt-intro">{intro}</p>
      <ul class="opt-list">
        {#each options as opt (opt.key)}
          <li>
            <button class="opt-row" type="button" onclick={() => onchoose(opt.key)}>
              <span class="opt-primary">{opt.primary}</span>
              <span class="opt-desc">{opt.desc}</span>
            </button>
          </li>
        {/each}
      </ul>
    </div>
  </div>
</div>

<style lang="scss">
  // Full-screen dimmed backdrop; the modal is centered. No click-to-close.
  .overlay {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    z-index: 200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(0, 0, 0, 0.4);
  }

  // Compact: a short list of choices, so it sizes to its content.
  .modal {
    width: 100%;
    max-width: 460px;
    display: flex;
    flex-direction: column;
    background: var(--color-bg);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 8px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.3);
    overflow: hidden;
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 8px 8px 12px;
    border-bottom: 1px solid var(--color-border);
  }

  .modal-title {
    margin: 0;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--color-heading);
  }

  .modal-close {
    flex: none;
    width: 26px;
    height: 26px;
    padding: 0;
    font-size: 0.9rem;
    line-height: 1;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
      color: var(--color-text);
    }
  }

  .opt-body {
    padding: 12px;
  }

  .opt-intro {
    margin: 0 0 10px;
    font-size: 0.82rem;
    color: var(--color-text-muted);
  }

  .opt-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  // One choice: the concrete key (address or domain) on top, its meaning below.
  // Full-width clickable row.
  .opt-row {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
    width: 100%;
    padding: 8px 10px;
    text-align: left;
    background: var(--color-surface);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 6px;
    cursor: pointer;

    &:hover {
      background: var(--color-hover);
      border-color: var(--color-accent, var(--color-border-strong));
    }
  }

  .opt-primary {
    font-size: 0.84rem;
    font-weight: 600;
    overflow-wrap: anywhere;
  }

  .opt-desc {
    font-size: 0.74rem;
    color: var(--color-text-muted);
  }
</style>
