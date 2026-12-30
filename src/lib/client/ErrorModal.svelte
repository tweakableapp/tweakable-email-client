<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
A generic error modal: shown when an action against the server (or any other
operation whose failure is the user's business) returns an error. The message
text is passed in by the parent; this component only presents it.

Deliberately NOT closable by clicking the backdrop - an error the user should
read is dismissed on purpose, via the ✕, the OK button, or Esc, like the other
modals in the app.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';

  const context = getAppContext();

  /**
   * `above` lifts it over the Settings dialogs (their layers sit at 1100-1300).
   */
  const {
    message,
    above = false,
    onclose,
  }: { message: string; above?: boolean; onclose: () => void } = $props();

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
<div class="overlay" class:above>
  <div
    class="modal"
    role="alertdialog"
    aria-modal="true"
    aria-label={context.t(
      'Something went wrong',
      'Un problème est survenu',
      'Etwas ist schiefgelaufen',
      'Algo salió mal',
      '問題が発生しました',
    )}
  >
    <header class="modal-head">
      <h3 class="modal-title">
        {context.t(
          'Something went wrong',
          'Un problème est survenu',
          'Etwas ist schiefgelaufen',
          'Algo salió mal',
          '問題が発生しました',
        )}
      </h3>
      <button
        class="modal-close"
        type="button"
        onclick={onclose}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </header>

    <div class="error-body">
      <p class="error-text">{message}</p>
    </div>

    <footer class="modal-foot">
      <button class="foot-btn" type="button" onclick={onclose}
        >{context.t('OK', 'OK', 'OK', 'Aceptar', 'OK')}</button
      >
    </footer>
  </div>
</div>

<style lang="scss">
  // Full-screen dimmed backdrop; the modal is centered. No click-to-close.
  .overlay {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    z-index: 220;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(0, 0, 0, 0.4);

    &.above {
      z-index: 1400;
    }
  }

  // Small - an error message is short. Capped so a long server string wraps and
  // scrolls rather than stretching the dialog.
  .modal {
    width: 100%;
    max-width: 460px;
    max-height: 70vh;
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
    color: var(--color-error);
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
  }

  .modal-close:hover {
    background: var(--color-hover);
    color: var(--color-text);
  }

  .error-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 14px 14px 16px;
  }

  // The message: wrapped, selectable so it can be copied by hand, and
  // break-anything so a long unbroken server token can't force a sideways
  // scroll.
  .error-text {
    margin: 0;
    font-size: 0.85rem;
    line-height: 1.5;
    color: var(--color-text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }

  .modal-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--color-border);
  }

  // Small quiet action button, matching the other modals' footer buttons.
  .foot-btn {
    padding: 2px 12px;
    font-size: 0.78rem;
    font-weight: 500;
    line-height: 1.4;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid var(--color-border-strong);
    border-radius: 4px;
    cursor: pointer;
  }

  .foot-btn:hover {
    background: var(--color-hover);
    color: var(--color-text);
  }
</style>
