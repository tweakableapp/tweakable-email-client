<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
The viewer of .eml files opened with the app (a file manager's "Open with" /
double-click - the app declares the `eml` extension). A large modal over the
main screen showing one message file in the same <ReadingPane> the mail view
uses (find, zoom, the sealed MessageFrame body), with its sender / recipients /
date, its attachments, a Source view, and "Import into…" to store it in one of
the account folders. Several opened files are browsed with ‹ ›.

Read-only and local: the files were parsed by the backend into its opened-file
store (`eml_open`, emlService.ts), nothing is in the database until the user
imports. Remote images stay blocked unless the user allows them for this file
(not remembered - the sender rules are the mail view's).
Closed by ✕ only - never by the backdrop, like the other modals; Esc belongs to
the find bar and the Source view.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';
  import { FULL_DATE, formatDateIn } from '$lib/common/dateLocale';
  import { listText } from '$lib/common/format';
  import { invoke, invokeStrict } from '$lib/client/backend';
  import { roleLabel, ROLES, type Role } from '$lib/common/mailLabels';
  import { hasBlockedRemoteContent, parseAddr, type EmlFile } from '$lib/client/mailContent';
  import AttachmentsBadge from '$lib/client/AttachmentsBadge.svelte';
  import ReadingPane from '$lib/client/ReadingPane.svelte';
  import { pointerOverFrameIn } from '$lib/client/frameHover';
  import SourceModal from '$lib/client/SourceModal.svelte';
  import ErrorModal from '$lib/client/ErrorModal.svelte';
  import ContextMenu from '$lib/client/ContextMenu.svelte';

  const context = getAppContext();

  const {
    files,
    accounts,
    fontName = '',
    onclose,
    onimported,
  }: {
    files: EmlFile[];
    accounts: { id: number; name: string }[];
    /**
     * The preferred message font (Settings > Appearance), forced when set; '' =
     * the message's own fonts.
     */
    fontName?: string;
    onclose: () => void;
    /**
     * A file was imported into `role` of `accountId` - the main screen
     * refreshes that folder.
     */
    onimported: (role: Role, accountId: number) => void;
  } = $props();

  /**
   * The file shown: the newest opened one first (a later "Open with" jumps to
   * it).
   */
  let index = $state(0);
  let lastCount = 0;
  $effect(() => {
    if (files.length > lastCount) index = files.length - 1;
    else if (index >= files.length) index = Math.max(0, files.length - 1);
    lastCount = files.length;
  });
  const file = $derived(files[index] ?? null);

  /**
   * Remote images: allowed per file, for this viewing only.
   */
  let allowedTokens = $state<string[]>([]);
  const remoteAllowed = $derived(!!file && allowedTokens.includes(file.token));
  const remoteBlocked = $derived(
    !!file && !remoteAllowed && hasBlockedRemoteContent(file.bodyHtml),
  );

  let msgZoom = $state(1);
  let sourceOpen = $state(false);
  let sourceText = $state<string | undefined>(undefined);
  let importOpen = $state(false);
  let importing = $state(false);
  let error = $state('');
  let done = $state('');
  let doneTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * The reading pane, so the main screen's Ctrl+F (app://find) can open its
   * find bar.
   */
  let readingPaneRef = $state<{ openFind: () => void } | undefined>();
  let bodyEl = $state<HTMLElement | null>(null);

  export function openFind() {
    readingPaneRef?.openFind();
  }

  /**
   * The main screen's Ctrl+wheel over a message frame (app://ctrl-wheel, `dir`
   * -1 = in): zoom this message when the pointer is over its frame
   * (frameHover.ts). Returns whether it was.
   */
  export function wheelZoom(dir: number): boolean {
    if (!pointerOverFrameIn(bodyEl)) return false;
    const z = msgZoom + (dir < 0 ? 0.1 : -0.1);
    msgZoom = Math.min(3, Math.max(0.5, Math.round(z * 10) / 10));
    return true;
  }

  /**
   * Addresses joined the language's way (Japanese 、).
   */
  const addrList = (list: string[]) => listText(context, list.map(addrText));

  const addrText = (s: string) => {
    const a = parseAddr(s);
    return a.name ? `${a.name} <${a.email}>` : a.email;
  };

  async function showSource() {
    if (!file) return;
    sourceText = (await invoke<string>('eml_source', { token: file.token })) ?? '';
    sourceOpen = true;
  }

  async function importInto(role: Role, accountId: number) {
    if (!file) return;
    importOpen = false;
    importing = true;
    try {
      const r = await invokeStrict<{ imported: number; warning: string }>('eml_import', {
        token: file.token,
        role,
        accountId,
      });
      // Accepted by the server but not in the folder (e.g. Gmail already holds
      // that message).
      if (r.warning) {
        error = r.warning;
        return;
      }
      const account = accounts.find((a) => a.id === accountId)?.name ?? '';
      const folder = roleLabel(context, role);
      const where =
        accounts.length > 1
          ? context.t(
              `${folder} (${account})`,
              `${folder} (${account})`,
              `${folder} (${account})`,
              `${folder} (${account})`,
              `${folder}（${account}）`,
            )
          : folder;
      clearTimeout(doneTimer);
      done = context.t(
        `Imported into ${where}.`,
        `Importé dans ${where}.`,
        `Importiert in ${where}.`,
        `Importado en ${where}.`,
        `${where}にインポートしました。`,
      );
      doneTimer = setTimeout(() => (done = ''), 6000);
      onimported(role, accountId);
    } catch (e) {
      error = String(e);
    } finally {
      importing = false;
    }
  }
</script>

<div class="overlay">
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    aria-label={context.t(
      'Message file',
      'Fichier de message',
      'Nachrichtendatei',
      'Archivo de mensaje',
      'メッセージファイル',
    )}
  >
    <header class="modal-head">
      <h3 class="modal-title">
        {context.t(
          'Message file',
          'Fichier de message',
          'Nachrichtendatei',
          'Archivo de mensaje',
          'メッセージファイル',
        )}{#if file}<span class="file-name">{file.fileName}</span>{/if}
      </h3>
      {#if files.length > 1}
        <div class="pager">
          <button
            class="pager-btn"
            type="button"
            disabled={index === 0}
            onclick={() => (index -= 1)}
            aria-label={context.t(
              'Previous file',
              'Fichier précédent',
              'Vorherige Datei',
              'Archivo anterior',
              '前のファイル',
            )}>‹</button
          >
          <span class="pager-count">{index + 1} / {files.length}</span>
          <button
            class="pager-btn"
            type="button"
            disabled={index >= files.length - 1}
            onclick={() => (index += 1)}
            aria-label={context.t(
              'Next file',
              'Fichier suivant',
              'Nächste Datei',
              'Archivo siguiente',
              '次のファイル',
            )}>›</button
          >
        </div>
      {/if}
      {#if done}<span class="done-pill">{done}</span>{/if}
      <button
        class="modal-close"
        type="button"
        onclick={onclose}
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
      >
    </header>

    <div class="viewer-body">
      {#snippet attachmentsBar()}
        {#if file}
          <AttachmentsBadge attachments={file.attachments} emlToken={file.token} />
        {/if}
      {/snippet}
      <ReadingPane
        bind:this={readingPaneRef}
        {msgZoom}
        onmsgzoom={(z) => (msgZoom = z)}
        onbodyel={(el) => (bodyEl = el)}
        open={!!file}
        subject={file?.subject ||
          context.t(
            '(no subject)',
            '(sans objet)',
            '(kein Betreff)',
            '(sin asunto)',
            '（件名なし）',
          )}
        html={file?.bodyHtml ?? ''}
        text={file?.body ?? ''}
        {remoteAllowed}
        {remoteBlocked}
        forceDefaultFont={fontName !== ''}
        {fontName}
        frameKey={file ? `eml:${file.token}:${remoteAllowed}` : ''}
        onRequestAllowRemote={() => {
          if (file) allowedTokens = [...allowedTokens, file.token];
        }}
        footer={file?.attachments.length ? attachmentsBar : undefined}
      >
        {#snippet actions()}
          {#if file}
            <!-- Import into… - a popover listing each account's folders. -->
            <div class="import-wrap">
              <button
                class="section-action primary"
                disabled={importing || accounts.length === 0}
                onclick={() => (importOpen = !importOpen)}
                >{importing
                  ? context.t(
                      'Importing…',
                      'Importation…',
                      'Wird importiert…',
                      'Importando…',
                      'インポートしています…',
                    )
                  : context.t(
                      'Import into…',
                      'Importer dans…',
                      'Importieren in…',
                      'Importar en…',
                      'インポート先…',
                    )}</button
              >
              {#if importOpen}
                <ContextMenu below layer="viewer" onclose={() => (importOpen = false)}>
                  {#each accounts as account (account.id)}
                    {#if accounts.length > 1}
                      <div class="ctx-heading">{account.name}</div>
                    {/if}
                    {#each ROLES as role (role)}
                      <button role="menuitem" onclick={() => importInto(role, account.id)}
                        >{roleLabel(context, role)}</button
                      >
                    {/each}
                  {/each}
                </ContextMenu>
              {/if}
            </div>
            <button class="section-action" onclick={showSource}
              >{context.t('Source', 'Source', 'Quelltext', 'Código fuente', 'ソース')}</button
            >
          {/if}
        {/snippet}
        {#snippet meta()}
          {#if file}
            <span class="meta-item">
              <img class="meta-sender-icon" src="/images/user.png" alt="" aria-hidden="true" />
              <span class="meta-value">{addrText(file.sender)}</span>
            </span>
            {#if file.recipients.length}
              <span class="meta-item meta-sep">
                <span class="meta-label">{context.t('To', 'À', 'An', 'Para', '宛先')}</span>
                <span class="meta-value">{addrList(file.recipients)}</span>
              </span>
            {/if}
            {#if file.cc.length}
              <span class="meta-item meta-sep">
                <span class="meta-label">{context.t('Cc', 'Cc', 'Cc', 'CC', 'CC')}</span>
                <span class="meta-value">{addrList(file.cc)}</span>
              </span>
            {/if}
            {#if file.sentDate > 0}
              <span class="meta-item meta-sep meta-date">
                <span class="meta-value meta-datevalue"
                  >{formatDateIn(context.getCurrentLang(), file.sentDate, FULL_DATE)}</span
                >
              </span>
            {/if}
          {/if}
        {/snippet}
      </ReadingPane>
    </div>
  </div>
  {#if sourceOpen}
    <SourceModal text={sourceText} onclose={() => (sourceOpen = false)} />
  {/if}
  {#if error}
    <ErrorModal message={error} above onclose={() => (error = '')} />
  {/if}
</div>

<style lang="scss">
  // Same backdrop as the other modals: below the 32px titlebar, so its window
  // controls and the Assistant button stay reachable.
  .overlay {
    position: fixed;
    inset: 32px 0 0 0;
    z-index: 200;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    background: rgba(0, 0, 0, 0.4);
  }

  // Large: it is a whole message.
  .modal {
    width: 100%;
    max-width: 1100px;
    height: 100%;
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
    gap: 10px;
    padding: 8px 8px 8px 12px;
    border-bottom: 1px solid var(--color-border);
  }

  .modal-title {
    flex: 1;
    min-width: 0;
    margin: 0;
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--color-heading);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .file-name {
    margin-left: 8px;
    font-weight: 400;
    color: var(--color-text-muted);
  }

  .pager {
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .pager-count {
    font-size: 0.78rem;
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .pager-btn,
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

    &:hover:not(:disabled) {
      background: var(--color-hover);
      color: var(--color-text);
    }

    &:disabled {
      opacity: 0.4;
      cursor: default;
    }
  }

  // The import result, the app's green result pill.
  .done-pill {
    flex: none;
    padding: 2px 10px;
    font-size: 0.75rem;
    font-weight: 600;
    color: #fff;
    background: var(--color-success);
    border-radius: 999px;
  }

  .viewer-body {
    flex: 1;
    min-height: 0;
    display: flex;
  }

  // --- The `actions` snippet buttons, the reading pane's quiet section-bar
  //     button (each parent of <ReadingPane> carries its own copy, like
  //     FeedsView).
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

    &:disabled {
      opacity: 0.5;
      cursor: default;
    }
  }

  // --- The `meta` snippet content (sender, recipients, date), as in the mail
  //     view.
  .meta-item {
    display: flex;
    align-items: baseline;
    gap: 5px;
    min-width: 0;
  }

  .meta-sep {
    border-left: 1px solid var(--color-border-strong);
    padding-left: 16px;
  }

  .meta-date {
    flex: none;
  }

  .meta-label {
    flex: none;
    color: var(--color-text-muted);
  }

  .meta-value {
    min-width: 0;
    color: var(--color-text);
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  .meta-sender-icon {
    flex: none;
    width: 0.95em;
    height: 0.95em;
    object-fit: contain;
    opacity: 0.7;
    align-self: center;
  }

  .meta-datevalue {
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }
</style>
