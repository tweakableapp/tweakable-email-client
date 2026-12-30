<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
SettingsDialog.svelte - a mid-size dialog of Settings (an account, a contact, a
known address, a blocked sender, a feed, the vault, a connection test): a
dimming backdrop, a box sized to its content with a titled header and its ✕, the
form body (the caller's children) and a footer (the caller's `footer` snippet),
moved to the end of <body> (portal.ts) so the host's rules never reach it. The
backdrop does NOT close it on a click - only the ✕, Esc (handled by Settings) or
the caller's own buttons do.

The look of what goes inside is here too: `.field` (a label over its control),
`.field-row` (fields side by side), `.form-intro` / `.form-error` paragraphs,
and the footer's buttons - `.btn-danger` (the confirm-step Delete) and
`.btn-danger.delete` (the first, subtler Delete), `.confirm-text` (the question
next to them). The raised `.button` / `.btn-secondary` faces are in app.scss
(shared with the Settings panes).

`layer`: `settings` = above the Settings dialog, `all` = above everything,
another of these dialogs included (the vault dialogs; a connection test, opened
from the account dialog).
=============================================================================-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { portal } from './portal';
  import { tip } from './tooltip';

  const context = getAppContext();

  const {
    id,
    title,
    layer = 'settings',
    onclose,
    children,
    footer,
  }: {
    /**
     * The title's element id (the dialog's accessible name).
     */
    id: string;
    title: string;
    layer?: 'settings' | 'all';
    onclose: () => void;
    children: Snippet;
    footer: Snippet;
  } = $props();
</script>

<div
  class="modal-backdrop"
  use:portal
  class:over-settings={layer === 'settings'}
  class:over-all={layer === 'all'}
>
  <div class="modal modal-dialog" role="dialog" aria-modal="true" aria-labelledby={id}>
    <div class="modal-header">
      <h2 {id}>{title}</h2>
      <button
        class="modal-close"
        use:tip={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
        onclick={onclose}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </div>
    <div class="modal-form">
      {@render children()}
    </div>
    <div class="modal-footer">
      {@render footer()}
    </div>
  </div>
</div>

<style lang="scss">
  .modal-backdrop {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    z-index: 1100;
    display: grid;
    place-items: center;
    background: var(--color-backdrop);
  }

  .modal {
    display: flex;
    flex-direction: column;
    background: var(--color-surface);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 10px;
    box-shadow: 0 16px 50px rgba(0, 0, 0, 0.55);
    overflow: hidden;
    font-family: var(--font-sans);
  }

  // Above the Settings dialog.
  .modal-backdrop.over-settings {
    z-index: 1100;
  }

  // Above everything, including the account dialog a connection test is opened
  // from.
  .modal-backdrop.over-all {
    z-index: 1300;
  }

  // A compact box sized to its content, rather than the large inset Settings
  // dialog.
  .modal.modal-dialog {
    width: min(480px, calc(100vw - 48px));
    height: auto;
    max-height: calc(100vh - 48px);
    border-radius: 8px;
  }

  // Simple stacked form body: .field = label over control, .field-row puts
  // several fields side by side (server + port).
  .modal-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 14px 16px;
    overflow: auto;

    :global(.field) {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    :global(.field.grow) {
      flex: 1;
      min-width: 0;
    }

    :global(.field.port) {
      flex: 0 0 90px;
    }

    :global(.field-row) {
      display: flex;
      gap: 10px;
    }

    :global(label) {
      font-size: 0.8rem;
      color: var(--color-text-muted);
    }

    :global(input),
    :global(select),
    :global(textarea) {
      width: 100%;
      font-size: 0.85rem;
    }

    // An explanatory paragraph at the top of a dialog form (the vault dialogs).
    :global(.form-intro) {
      margin: 0 0 4px;
      font-size: 0.8rem;
      line-height: 1.4;
      color: var(--color-text-muted);
    }

    :global(.form-error) {
      margin: 0;
      font-size: 0.8rem;
      color: var(--color-error);
    }
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px;
    border-bottom: 1px solid var(--color-border);

    h2 {
      margin: 0;
      font-size: 0.82rem;
      color: var(--color-heading);
    }
  }

  .modal-close {
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    padding: 0;
    background: transparent;
    color: var(--color-text-muted);
    border: 0;
    border-radius: 4px;
    font-size: 0.8rem;

    &:hover {
      background: var(--color-hover);
      color: var(--color-text);
    }
  }

  .modal-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 6px 10px;
    border-top: 1px solid var(--color-border);

    :global(.button) {
      padding: 0.3rem 0.7rem;
      font-size: 0.82rem;
    }

    // Destructive actions. The confirm-step Delete is a raised red - it is the
    // real, destructive one.
    :global(.btn-danger) {
      background: linear-gradient(#d83341, #c21f2d);
      border-color: #a91c28;
      color: #fff;
    }

    :global(.btn-danger:hover:not(:disabled)) {
      background: linear-gradient(#c92b38, #ab1b27);
      border-color: #a91c28;
      color: #fff;
    }

    // The initial Delete (left of Save) is subtler: the near-white secondary
    // face in red, filling red on hover.
    :global(.btn-danger.delete) {
      margin-right: auto;
      background: linear-gradient(#fff, #f1f1f4);
      border-color: #e0b2b7;
      color: #c21f2d;
      font-weight: 400;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    }

    :global(.btn-danger.delete:hover:not(:disabled)) {
      background: linear-gradient(#d83341, #c02130);
      border-color: #a91c28;
      color: #fff;
    }

    :global(.confirm-text) {
      margin-right: auto;
      font-size: 0.82rem;
      color: var(--color-text);
    }
  }

  @media (prefers-color-scheme: dark) {
    .modal-footer :global(.btn-danger.delete) {
      background: linear-gradient(#46464e, #393940);
      border-color: #6a3236;
      color: #f08a8f;
      box-shadow:
        inset 0 1px 0 rgba(255, 255, 255, 0.06),
        0 1px 2px rgba(0, 0, 0, 0.45);
    }
  }
</style>
