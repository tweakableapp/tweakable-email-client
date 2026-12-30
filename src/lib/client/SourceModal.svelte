<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
The "Source" view of a message: a modal showing the full RFC 5322 text -
every header plus the MIME body - with a Copy button that puts the whole
thing on the clipboard.

The text comes from the backend (`message_source`), NOT assembled here: it is
the message's raw bytes as stored (fetched from the server on first use).

Rendered by the parent while its `open` flag is set (the trigger button lives
in the reading pane's title bar, so it can share that bar's styling). Closes
by ✕ / Esc only - not by clicking the backdrop, like the other modals.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke } from '$lib/client/backend';

  const context = getAppContext();

  /**
   * `messageId` fetches the raw RFC 5322 message via the backend (mail). `text`
   * shows a string directly, no fetch (a feed item's raw HTML content) -
   * exactly one of the two is given.
   */
  const { messageId, text, onclose }: { messageId?: number; text?: string; onclose: () => void } =
    $props();

  let source = $state('');
  let loading = $state(true);
  /**
   * The <pre> holding the text - the fallback copy path selects it.
   */
  let pre = $state<HTMLPreElement | null>(null);
  let copied = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  // With `text` given, show it directly (a feed item's HTML - no backend call).
  // Otherwise fetch the raw message once per opening, keyed by `messageId`.
  $effect(() => {
    if (text !== undefined) {
      source = text;
      loading = false;
      return;
    }
    const id = messageId;
    loading = true;
    void (async () => {
      const fetched = await invoke<string>('message_source', { id });
      if (id !== messageId) return; // a newer request won
      source = fetched ?? '';
      loading = false;
    })();
  });

  /**
   * Copy the whole source. The clipboard API is the normal path; if it is
   * blocked, fall back to selecting the <pre> and asking the document to copy,
   * so the button still does something. Either way the text stays selectable by
   * hand.
   */
  async function copy() {
    try {
      await navigator.clipboard.writeText(source);
    } catch {
      if (!pre) return;
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('copy');
      sel?.removeAllRanges();
    }
    copied = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => (copied = false), 1500);
  }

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
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    aria-label={context.t(
      'Message source',
      'Source du message',
      'Quelltext der Nachricht',
      'Código fuente del mensaje',
      'メッセージのソース',
    )}
  >
    <header class="modal-head">
      <h3 class="modal-title">
        {context.t(
          'Message source',
          'Source du message',
          'Quelltext der Nachricht',
          'Código fuente del mensaje',
          'メッセージのソース',
        )}
      </h3>
      <button
        class="modal-close"
        type="button"
        onclick={onclose}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </header>

    <div class="source-body">
      {#if loading}
        <p class="source-note">
          {context.t(
            'Loading the source…',
            'Chargement de la source…',
            'Quelltext wird geladen…',
            'Cargando el código fuente…',
            'ソースを読み込んでいます…',
          )}
        </p>
      {:else if source === ''}
        <p class="source-note">
          {context.t(
            'No source available for this message.',
            'Aucune source disponible pour ce message.',
            'Für diese Nachricht ist kein Quelltext verfügbar.',
            'No hay código fuente disponible para este mensaje.',
            'このメッセージのソースはありません。',
          )}
        </p>
      {:else}
        <pre bind:this={pre} class="source-text">{source}</pre>
      {/if}
    </div>

    <footer class="modal-foot">
      <button class="foot-btn" type="button" disabled={loading || source === ''} onclick={copy}>
        {copied
          ? context.t('Copied!', 'Copié!', 'Kopiert!', '¡Copiado!', 'コピーしました！')
          : context.t('Copy', 'Copier', 'Kopieren', 'Copiar', 'コピー')}
      </button>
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
    z-index: 200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
    background: rgba(0, 0, 0, 0.4);
  }

  // Wider and taller than the attachments modal - a message source is long, and
  // its lines (base64 chunks, folded headers) want the width.
  .modal {
    width: 100%;
    max-width: 900px;
    height: 85vh;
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
  }

  .modal-close:hover {
    background: var(--color-hover);
    color: var(--color-text);
  }

  .source-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    background: var(--color-surface);
  }

  // The raw text: monospace, and wrapped rather than scrolled sideways so a
  // long base64 line or header stays readable. Selectable + a text cursor, so
  // the source can be picked apart by hand as well as copied wholesale.
  .source-text {
    margin: 0;
    padding: 10px 12px;
    font-family: ui-monospace, 'DejaVu Sans Mono', Menlo, Consolas, monospace;
    font-size: 0.78rem;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    color: var(--color-text);
    user-select: text;
    cursor: text;
  }

  .source-note {
    margin: 12px;
    font-size: 0.82rem;
    color: var(--color-text-muted);
  }

  .modal-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--color-border);
  }

  // Small quiet action button (resets the loud global button style), matching
  // the attachments modal.
  .foot-btn {
    padding: 2px 10px;
    font-size: 0.78rem;
    font-weight: 500;
    line-height: 1.4;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid var(--color-border-strong);
    border-radius: 4px;
    cursor: pointer;
  }

  .foot-btn:hover:not(:disabled) {
    background: var(--color-hover);
    color: var(--color-text);
    border-color: var(--color-border-strong);
  }

  .foot-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
