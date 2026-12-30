<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
Attachments entry for the reading pane's footer bar (under the message body): a
paperclip plus the file count and "attachment(s)". Clicking it opens a small
modal that lists the files, each with:
  - Preview (images)   -> an inline preview inside the modal; clicking the
                          preview opens the image full-size in the OS default
                          app
  - Open (other types) -> the OS default app, for whitelisted types only
    (OPEN_EXTS)
  - Download           -> a native save dialog (backend writes the bytes),
                          then a transient "Saved …" line in the footer
and a "Download all" button (into a folder picked in a native dialog).

The modal is closed only by its ✕ / Esc - clicking outside does NOT close it
(unlike the header info popovers). Attachment bytes are fetched on demand from
the backend (decoded from the message's stored raw source - they are not stored
separately).
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import { formatSize } from '$lib/common/format';
  import { labelParts } from '$lib/common/i18n';
  import { invoke, mailBridge } from '$lib/client/backend';
  import { tip } from '$lib/client/tooltip';

  const context = getAppContext();

  type Attachment = { id: number; filename: string; mimeType: string; sizeBytes: number };
  /**
   * `inSpam`: the open message is in the Spam folder. Opening an attachment
   * with the OS default app is deliberately withheld there (a spam attachment
   * must not be launched by a click) - only preview (images) and download
   * remain. `emlToken`: the attachments of an .eml file opened in the viewer
   * (EmlViewer), served from the backend's opened-file store instead of a
   * stored message (`messageId` is then unused).
   */
  const {
    attachments,
    messageId = 0,
    inSpam = false,
    emlToken,
  }: {
    attachments: Attachment[];
    messageId?: number;
    inSpam?: boolean;
    emlToken?: string;
  } = $props();

  /**
   * "Attachments (3)": the count inside the label, in the language's own
   * brackets.
   */
  const attachmentsTitle = $derived(
    context.t(
      `Attachments (${attachments.length})`,
      `Pièces jointes (${attachments.length})`,
      `Anhänge (${attachments.length})`,
      `Archivos adjuntos (${attachments.length})`,
      `添付ファイル（${attachments.length}）`,
    ),
  );

  /**
   * The badge's "3 attachments", cut where the count goes (styled on its own).
   */
  const countParts = $derived(
    labelParts(
      attachments.length === 1
        ? context.t(
            '{count} attachment',
            '{count} pièce jointe',
            '{count} Anhang',
            '{count} archivo adjunto',
            '添付ファイル{count}件',
          )
        : context.t(
            '{count} attachments',
            '{count} pièces jointes',
            '{count} Anhänge',
            '{count} archivos adjuntos',
            '添付ファイル{count}件',
          ),
    ),
  );

  /**
   * The command for an attachment action: `attachment_<x>` on a stored message,
   * `eml_attachment_<x>` (with the token) on an opened file.
   */
  const cmd = (name: string, args: Record<string, unknown>): [string, Record<string, unknown>] =>
    emlToken ? [`eml_${name}`, { token: emlToken, ...args }] : [name, args];

  let open = $state(false);
  /**
   * Inline image preview - only ONE open at a time. `previewId` is the open
   * attachment (or null); `previewUrl` its lazily-fetched data URL.
   */
  let previewId = $state<number | null>(null);
  let previewUrl = $state('');
  /**
   * Transient success line in the footer (e.g. after a download).
   */
  let status = $state('');
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  function flash(msg: string) {
    status = msg;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (status = ''), 3000);
  }

  const isImage = (a: Attachment) => a.mimeType.startsWith('image/');

  /**
   * Whitelist of extensions we are willing to launch with the OS default app
   * (the "Open" action / clicking an image preview to open it full-size).
   * Deliberately a WHITELIST, not a blacklist: anything not listed - including
   * unknown / extension-less files - is download-only. Excluded on purpose:
   * executables & scripts (exe, msi, bat, cmd, com, scr, ps1, sh, js, vbs, jar,
   * app, dmg, pkg, deb, rpm, apk, appimage, reg, lnk, desktop), MACRO-enabled
   * Office (docm, xlsm, pptm - the plain docx/xlsx/pptx below cannot run
   * macros), html/htm/svg/mht (script/phishing capable), and archives (zip,
   * rar, 7z, tar, gz, iso - opaque, a double-click may auto-extract/run). A
   * Spam message never gets Open regardless (see `inSpam`).
   */
  const OPEN_EXTS = new Set<string>([
    // documents
    'pdf',
    'txt',
    'text',
    'log',
    'md',
    'markdown',
    'rtf',
    'doc',
    'docx',
    'xls',
    'xlsx',
    'ppt',
    'pptx',
    'odt',
    'ods',
    'odp',
    'csv',
    'tsv',
    'epub',
    'ics',
    // images (raster only; svg is excluded)
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
    'bmp',
    'tiff',
    'tif',
    'heic',
    'heif',
    'avif',
    'ico',
    // audio
    'mp3',
    'wav',
    'flac',
    'ogg',
    'oga',
    'm4a',
    'aac',
    'opus',
    'wma',
    'aiff',
    'aif',
    'mid',
    'midi',
    // video
    'mp4',
    'm4v',
    'webm',
    'mov',
    'mkv',
    'avi',
    'wmv',
    'mpg',
    'mpeg',
    '3gp',
  ]);

  const extOf = (name: string) => {
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
  };

  /**
   * May this attachment be opened with the OS default app? Never in Spam; then
   * raster images are always openable (the MIME is trustworthy - an
   * extension-less photo still previews & opens), SVG excluded; everything else
   * must be on the extension whitelist.
   */
  const canOpen = (a: Attachment) => {
    if (inSpam) return false;
    if (isImage(a) && a.mimeType !== 'image/svg+xml') return true;
    return OPEN_EXTS.has(extOf(a.filename));
  };

  /**
   * Open toggles an inline preview; opening one closes any other (only one at a
   * time). The bytes come back base64 from the backend.
   */
  async function togglePreview(a: Attachment) {
    if (previewId === a.id) {
      previewId = null;
      previewUrl = '';
      return;
    }
    const b64 = await invoke<string>(...cmd('attachment_content', { id: a.id }));
    if (b64) {
      previewId = a.id;
      previewUrl = `data:${a.mimeType};base64,${b64}`;
    }
  }

  /**
   * Open the image full-size in the OS default app / browser.
   */
  const openFull = (a: Attachment) => void invoke(...cmd('attachment_open', { id: a.id }));

  /**
   * Save one attachment: the main process's native save dialog picks the path,
   * then the backend writes the decoded bytes there.
   */
  async function download(a: Attachment) {
    const target = await mailBridge()?.saveDialog?.({ defaultName: a.filename });
    if (!target) return; // cancelled
    const path = await invoke<string | null>(
      ...cmd('attachment_download', { id: a.id, path: target }),
    );
    if (path)
      flash(
        context.t(
          `Saved "${a.filename}"`,
          `« ${a.filename} » enregistré`,
          `„${a.filename}“ gespeichert`,
          `“${a.filename}” guardado`,
          `「${a.filename}」を保存しました`,
        ),
      );
  }

  /**
   * Save every attachment into a folder picked in the main process's native
   * dialog.
   */
  async function saveAll() {
    const target = await mailBridge()?.folderDialog?.();
    if (!target) return; // cancelled
    const dir = await invoke<string | null>(
      ...cmd('attachments_download_all', emlToken ? { dir: target } : { messageId, dir: target }),
    );
    if (dir) {
      flash(
        context.t(
          `Saved ${attachments.length} files`,
          `${attachments.length} fichiers enregistrés`,
          `${attachments.length} Dateien gespeichert`,
          `${attachments.length} archivos guardados`,
          `${attachments.length}個のファイルを保存しました`,
        ),
      );
    }
  }

  function close() {
    open = false;
    previewId = null;
    previewUrl = '';
  }

  // Esc closes; there is deliberately no outside-click handler.
  $effect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
</script>

<span class="att">
  <button
    class="att-trigger"
    type="button"
    onclick={() => (open = true)}
    aria-label={attachmentsTitle}
  >
    <!-- Paperclip: inline SVG (no external assets). -->
    <svg
      class="clip"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      role="img"
      aria-hidden="true"
    >
      <path
        d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
      />
    </svg>
    <span class="att-label"
      >{#each countParts as part, i (i)}{#if part.slot}<span class="att-count"
            >{attachments.length}</span
          >{:else}{part.text}{/if}{/each}</span
    >
  </button>
</span>

{#if open}
  <!-- Backdrop covers the screen but does NOT close on click. -->
  <div class="overlay">
    <div
      class="modal"
      role="dialog"
      aria-modal="true"
      aria-label={context.t(
        'Attachments',
        'Pièces jointes',
        'Anhänge',
        'Archivos adjuntos',
        '添付ファイル',
      )}
    >
      <header class="modal-head">
        <h3 class="modal-title">
          {attachmentsTitle}
        </h3>
        <button
          class="modal-close"
          type="button"
          onclick={close}
          aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
        >
      </header>

      <ul class="file-list">
        {#each attachments as a (a.id)}
          <li class="file">
            <div class="file-row">
              <!-- Cheap type glyph only - no bytes fetched (an image icon for
                   image rows, else the paperclip). Real thumbnails would need
                   the attachment bytes, which are deliberately fetched only on
                   demand (Preview / Open / Download). -->
              {#if isImage(a)}
                <svg
                  class="clip file-clip"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  role="img"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <polyline points="21 15 16 10 5 21" />
                </svg>
              {:else}
                <svg
                  class="clip file-clip"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  role="img"
                  aria-hidden="true"
                >
                  <path
                    d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"
                  />
                </svg>
              {/if}
              <span class="file-name" use:tip={a.filename}>{a.filename}</span>
              <span class="file-size">{formatSize(context, a.sizeBytes)}</span>
              <span class="file-actions">
                {#if isImage(a)}
                  <button class="file-btn" type="button" onclick={() => togglePreview(a)}>
                    {previewId === a.id
                      ? context.t('Hide', 'Masquer', 'Ausblenden', 'Ocultar', '非表示')
                      : context.t('Preview', 'Aperçu', 'Vorschau', 'Vista previa', 'プレビュー')}
                  </button>
                {:else if canOpen(a)}
                  <button class="file-btn" type="button" onclick={() => openFull(a)}>
                    {context.t('Open', 'Ouvrir', 'Öffnen', 'Abrir', '開く')}
                  </button>
                {/if}
                <button class="file-btn" type="button" onclick={() => download(a)}>
                  {context.t(
                    'Download',
                    'Télécharger',
                    'Herunterladen',
                    'Descargar',
                    'ダウンロード',
                  )}
                </button>
              </span>
            </div>
            {#if previewId === a.id}
              {#if canOpen(a)}
                <button
                  class="preview-btn"
                  type="button"
                  onclick={() => openFull(a)}
                  use:tip={context.t(
                    'Open full size',
                    'Ouvrir en taille réelle',
                    'In voller Größe öffnen',
                    'Abrir a tamaño real',
                    '実際のサイズで開く',
                  )}
                >
                  <img class="file-preview" src={previewUrl} alt={a.filename} />
                </button>
              {:else}
                <!-- Not openable (Spam, or a non-whitelisted type like SVG):
                     the preview stays inline-only, no click-to-open-full. -->
                <span class="preview-btn preview-static">
                  <img class="file-preview" src={previewUrl} alt={a.filename} />
                </span>
              {/if}
            {/if}
          </li>
        {/each}
      </ul>

      <footer class="modal-foot">
        <span class="status" aria-live="polite">{status}</span>
        <button class="save-all" type="button" onclick={saveAll}>
          {context.t(
            'Download all',
            'Tout télécharger',
            'Alle herunterladen',
            'Descargar todo',
            'すべてダウンロード',
          )}
        </button>
      </footer>
    </div>
  </div>
{/if}

<style lang="scss">
  // Sits in the reading pane's footer bar, under the body.
  .att {
    flex: none;
    align-self: center;
  }

  // Pill so the attachment count reads clearly in the footer bar. Wears
  // the compose window's attachment colours (blue outline + blue text on white,
  // filled blue on hover), so attachments look the same everywhere.
  .att-trigger {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 10px;
    border: 1px solid var(--color-attach);
    border-radius: 999px;
    background: var(--color-bg);
    color: var(--color-attach);
    cursor: pointer;
  }

  .att-trigger:hover {
    background: var(--color-action);
    border-color: var(--color-action);
    color: var(--color-action-text);
  }

  .clip {
    width: 13px;
    height: 13px;
    display: block;
  }

  .att-count {
    font-size: 0.8rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .att-label {
    font-size: 0.8rem;
    font-weight: 600;
  }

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

  .modal {
    width: 100%;
    max-width: 480px;
    max-height: 80vh;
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

  .file-list {
    margin: 0;
    padding: 6px;
    list-style: none;
    overflow: auto;
  }

  .file {
    padding: 4px 6px;
    border-radius: 5px;
  }

  // A faint wash of the attachment blue on the hovered row.
  .file:hover {
    background: color-mix(in srgb, var(--color-attach) 8%, var(--color-bg));
  }

  .file-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .file-clip {
    flex: none;
    color: var(--color-attach);
  }

  .file-name {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--color-attach);
  }

  .file-size {
    flex: none;
    font-size: 0.78rem;
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .file-actions {
    flex: none;
    display: flex;
    gap: 6px;
  }

  // Small action buttons in the attachment colours (the pill / the compose
  // "Attach a file" button): blue outline + blue text, filled blue on hover.
  // "Download all" is the modal's main action, so it is filled blue already.
  .file-btn,
  .save-all {
    padding: 2px 8px;
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.3;
    background: var(--color-bg);
    color: var(--color-attach);
    border: 1px solid var(--color-attach);
    border-radius: 4px;
    cursor: pointer;
  }

  .file-btn:hover {
    background: var(--color-action);
    color: var(--color-action-text);
    border-color: var(--color-action);
  }

  .save-all {
    background: var(--color-action);
    border-color: var(--color-action);
    color: var(--color-action-text);
  }

  .save-all:hover {
    background: color-mix(in srgb, var(--color-action) 70%, #000);
    border-color: color-mix(in srgb, var(--color-action) 70%, #000);
    color: var(--color-action-text);
  }

  // The preview is a button (click = open full-size in the OS default app).
  .preview-btn {
    display: block;
    padding: 0;
    margin: 6px 0 2px 24px;
    border: 0;
    background: transparent;
    cursor: zoom-in;
  }

  .preview-btn:hover {
    background: transparent;
  }

  // Preview is display-only when the file may not be opened (no open-full
  // click).
  .preview-static {
    cursor: default;
  }

  // Bounded on BOTH axes so a large image (a full-res jpg) is scaled down to
  // fit the modal instead of blowing it out; aspect ratio is preserved.
  .file-preview {
    display: block;
    max-width: 100%;
    max-height: 340px;
    width: auto;
    height: auto;
    object-fit: contain;
    border: 1px solid var(--color-attach);
    border-radius: 4px;
    background: #fff;
  }

  .modal-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--color-border);
  }

  // Transient success line, left of the Save-all button. Rendered as a green
  // pill; `:not(:empty)` keeps it invisible (no empty box) when there is no
  // message.
  .status {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .status:not(:empty) {
    padding: 3px 9px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--color-success) 10%, var(--color-bg)); // pale green-grey
    color: color-mix(in srgb, var(--color-success) 75%, var(--color-text)); // muted green
    border: 1px solid color-mix(in srgb, var(--color-success) 30%, var(--color-bg));
  }
</style>
