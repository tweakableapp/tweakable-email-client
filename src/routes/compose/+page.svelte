<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // The "New message" window's content. A separate top-level window (opened by
  // the app's main process - window.tweakable.email.openCompose,
  // electron/email-client.cjs) loads this route, so it wears the shared title
  // bar from +layout but shows only the compose surface. The "From" dropdown
  // lists every account's send-from identities (aliases included), preselected
  // to Settings > Accounts > Main account.
  //============================================================================

  import { onMount, onDestroy, tick } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { formatSize } from '$lib/common/format';
  import { tip } from '$lib/client/tooltip';
  import { composeMode, composeModeOf } from '$lib/client/composeTitle';
  import { invoke, invokeStrict, listen, mailBridge } from '$lib/client/backend';
  import ComposeEditor from '$lib/client/ComposeEditor.svelte';
  import RecipientRows, {
    newRecipient,
    type Recipient,
    type RecipientKind,
  } from '$lib/client/RecipientRows.svelte';

  const context = getAppContext();

  type Identity = {
    id: number;
    email: string;
    displayName: string;
    isDefault: boolean;
  };
  type Account = {
    id: number;
    name: string;
    identities: Identity[];
  };

  let accounts = $state<Account[]>([]);
  /**
   * The selected send-from, keyed "<accountId>:<identityId>" so it names both
   * the identity and which account will send it.
   */
  let fromValue = $state('');

  /**
   * Recipients: one row each (RecipientRows.svelte); the first is the fixed To.
   */
  let recipients = $state<Recipient[]>([newRecipient('to', '')]);
  let rowsRef = $state<ReturnType<typeof RecipientRows>>();

  let subject = $state('');
  /**
   * The HTML body, mirrored out of the rich-text editor (debounced). At send we
   * read the editor directly via `editorRef.getHtml()` to skip the debounce.
   */
  let bodyHtml = $state('');
  /**
   * Seeds the editor once on mount (a continued draft's body); `setHtml`
   * applies a prefill live when the window is already open. See applyPrefill.
   */
  let initialBodyHtml = $state('');
  /**
   * The prefill's remote-image rule, for a fresh editor's mount (see Prefill).
   */
  let remoteImages = $state(false);
  let editorRef = $state<
    | {
        getHtml: () => string;
        setHtml: (v: string, remote?: boolean) => void;
        focusStart: () => void;
      }
    | undefined
  >();
  /**
   * Whether the initial focus goes to the editor (reply / reply-all - type
   * above the quote) rather than the To field (new / forward / continued
   * draft). Read by the To field's autofocus and passed to the editor's
   * mount-time autofocus.
   */
  let focusEditor = $state(false);
  /**
   * The message id of the draft being continued (Continue on a Drafts row), so
   * "Save draft" replaces it rather than adding a duplicate. Null for a new
   * message. See applyPrefill / saveDraft.
   */
  let draftSourceId = $state<number | null>(null);

  /**
   * Attachments are message-level, not body content: each becomes its own MIME
   * part at send time. We keep only the file's PATH (+ name/size for the
   * chip) - the backend reads the bytes when the message is built, so a large
   * file never rides through the page. Picked via the paperclip button in the
   * editor toolbar.
   */
  type Attachment = { path: string; name: string; size: number };
  let attachments = $state<Attachment[]>([]);
  let attachError = $state('');

  /**
   * Open the main process's native multi-select picker and append the chosen
   * files, skipping any already attached (same path).
   */
  async function pickAttachments() {
    attachError = '';
    let picked: Attachment[] | undefined;
    try {
      picked = (await mailBridge()?.pickAttachments?.()) as Attachment[];
    } catch {
      attachError = context.t(
        'Could not attach the selected file(s).',
        'Impossible de joindre le ou les fichiers choisis.',
        'Die ausgewählten Dateien konnten nicht angehängt werden.',
        'No se pudieron adjuntar los archivos seleccionados.',
        '選択したファイルを添付できませんでした。',
      );
      return;
    }
    if (!picked?.length) return; // cancelled
    const have = new Set(attachments.map((a) => a.path));
    attachments = [...attachments, ...picked.filter((a) => !have.has(a.path))];
  }

  function removeAttachment(path: string) {
    attachments = attachments.filter((a) => a.path !== path);
  }

  /**
   * A minimal address shape check for enabling Send (not full RFC validation).
   */
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /**
   * Squire leaves an "empty" body as markup like <div><br></div>; treat a body
   * as real only if it has visible text or an image.
   */
  function bodyIsEmpty(html: string): boolean {
    if (/<img\b/i.test(html)) return false;
    const text = html
      .replace(/<[^>]*>/g, '')
      .replace(/&nbsp;|\u00a0/gi, ' ')
      .trim();
    return text.length === 0;
  }

  /**
   * True while a send is in flight (disables the form + shows a status), and
   * the last send error (shown until dismissed or the next attempt).
   * `savingDraft` is the same for the "Save draft" action; both share the error
   * line, which names the action that failed (`errorAction`).
   */
  let sending = $state(false);
  let savingDraft = $state(false);
  let sendError = $state('');
  let errorAction = $state<'send' | 'draft'>('send');
  /**
   * Either action in flight - the form is disabled while one runs.
   */
  const busy = $derived(sending || savingDraft);

  /**
   * Send needs a sender and at least one well-formed recipient address.
   */
  const canSend = $derived(
    !busy && fromValue !== '' && recipients.some((r) => EMAIL_RE.test(r.value.trim())),
  );
  /**
   * A draft is worth saving once there is a subject, a body, or an attachment.
   */
  const canSaveDraft = $derived(
    !busy && (subject.trim() !== '' || !bodyIsEmpty(bodyHtml) || attachments.length > 0),
  );

  /**
   * Build MIME + submit over SMTP + save to Sent, all in the backend
   * (`send_message`).
   * The address strings are split into To/Cc by each row's kind; attachments go
   * as file paths (the backend reads the bytes). On success the compose window
   * closes; on failure the error is shown and the form re-enabled to retry.
   */
  async function sendMessage() {
    if (!canSend) return;
    sendError = '';
    sending = true;
    const pick = (kind: RecipientKind) =>
      recipients
        .filter((r) => r.kind === kind)
        .map((r) => r.value.trim())
        .filter(Boolean);
    const request = {
      from: fromValue,
      to: pick('to'),
      cc: pick('cc'),
      subject: subject.trim(),
      // Read straight from the editor, bypassing the debounced mirror, so a
      // fast click still sends the latest keystrokes.
      bodyHtml: editorRef?.getHtml() ?? bodyHtml,
      attachments: attachments.map((a) => a.path),
      // When composed from a draft (Continue), the backend removes that draft
      // from Drafts once the send succeeds.
      sourceId: draftSourceId,
    };
    try {
      await invokeStrict('send_message', { request });
    } catch (e) {
      errorAction = 'send';
      sendError = String(e);
      sending = false;
      return;
    }
    // Sent: close the compose window, past the discard-confirmation guard
    // below - the message is already sent, there is nothing to lose.
    closeWindow();
  }

  /**
   * Close this compose window for good (no discard question).
   */
  function closeWindow() {
    const bridge = mailBridge();
    if (bridge?.closeCompose) void bridge.closeCompose();
    else {
      sending = false; // a plain browser - no window to close
      savingDraft = false;
    }
  }

  /**
   * Save the message as-is to the account's Drafts folder (the backend builds
   * the MIME and APPENDs it - `save_draft`). On success the compose window
   * closes and the main window shows a green confirmation (it listens for
   * `draft://saved`); on failure the error is shown and the form re-enabled.
   * When continuing an existing draft (`draftSourceId`), that copy is replaced,
   * not duplicated.
   */
  async function saveDraft() {
    // Saved: close the compose window (the main window shows the confirmation),
    // past the discard-confirmation guard - the draft is saved.
    if (await storeDraft()) closeWindow();
  }

  /**
   * Save the form as a draft (`save_draft`); false when there was nothing to
   * save or it failed (the error shows in the window).
   */
  async function storeDraft(): Promise<boolean> {
    if (!canSaveDraft) return false;
    sendError = '';
    savingDraft = true;
    const pick = (kind: RecipientKind) =>
      recipients
        .filter((r) => r.kind === kind)
        .map((r) => r.value.trim())
        .filter(Boolean);
    const request = {
      from: fromValue,
      to: pick('to'),
      cc: pick('cc'),
      subject: subject.trim(),
      // Read straight from the editor, bypassing the debounced mirror.
      bodyHtml: editorRef?.getHtml() ?? bodyHtml,
      attachments: attachments.map((a) => a.path),
      sourceId: draftSourceId,
    };
    try {
      await invokeStrict('save_draft', { request });
    } catch (e) {
      errorAction = 'draft';
      sendError = String(e);
      savingDraft = false;
      return false;
    }
    return true;
  }

  /**
   * A prefill handed to the compose window: a continued draft, or a reply /
   * reply-all / forward context (the main process only forwards it - the shape
   * is owned here). `sourceId` is the draft being replaced, if any. `mode`
   * selects the window title (composeTitle.ts); `attachments` are files a
   * Forward carries over (already written to temp by `forward_attachments`,
   * same shape as the attach picker). Mode `attach` (files opened with the app)
   * only adds `attachments`. `remoteImages` = the source message's remote
   * images are allowed (its sender's rule in the reading pane), so the quoted
   * body shows them too (ComposeEditor).
   */
  type Prefill = {
    accountId: number;
    fromEmail: string;
    to: string[];
    cc: string[];
    subject: string;
    bodyHtml: string;
    sourceId: number | null;
    mode?: string;
    attachments?: Attachment[];
    remoteImages?: boolean;
  };

  /**
   * Fill the form from a prefill. Reused by the mount path (a fresh window) and
   * the live `app://compose-prefill` event (a window already open). Drives
   * Continue-draft and reply / reply-all / forward through one path.
   */
  function applyPrefill(p: Prefill) {
    // Files opened with the app: they only join the attachments - whatever is
    // already being written (From, recipients, subject, body) is left exactly
    // as it is.
    if (p.mode === 'attach') {
      const have = new Set(attachments.map((a) => a.path));
      attachments = [...attachments, ...(p.attachments ?? []).filter((a) => !have.has(a.path))];
      return;
    }
    composeMode.set(composeModeOf(p.mode));
    // Another message replaces this one: an error about the old one goes.
    sendError = '';
    // Reply / reply-all land the caret in the editor; everything else focuses
    // To.
    focusEditor = p.mode === 'reply' || p.mode === 'replyAll';
    fromValue = resolveFrom(p.accountId, p.fromEmail);
    const rows: Recipient[] = [];
    for (const v of p.to ?? []) rows.push(newRecipient('to', v));
    for (const v of p.cc ?? []) rows.push(newRecipient('cc', v));
    // The first row is the fixed "To" (no kind selector), so it must be a To.
    // If the draft had only Cc recipients, lead with an empty To row.
    if (rows.length === 0 || rows[0].kind !== 'to') {
      rows.unshift(newRecipient('to', ''));
    }
    recipients = rows;
    subject = p.subject ?? '';
    draftSourceId = p.sourceId ?? null;
    if (p.attachments?.length) attachments = p.attachments;
    const html = p.bodyHtml ?? '';
    remoteImages = p.remoteImages === true;
    initialBodyHtml = html; // seeds a fresh editor on mount
    bodyHtml = html; // keep the mirror in step so canSaveDraft is right at once
    editorRef?.setHtml(html, remoteImages); // live-apply when the editor already exists
    // Already-open window (live prefill): the editor's mount-time autofocus has
    // long passed, so place the caret here. A fresh window uses the `autofocus`
    // prop instead (the editor mounts after this runs).
    if (focusEditor) editorRef?.focusStart();
  }

  /**
   * The "<accountId>:<identityId>" key for a prefill's sender: the identity of
   * that account whose address matches, else the account's default identity.
   * No such account (a `mailto:` link names none, a draft's account was
   * removed): the main send-from (mainFromKey).
   */
  function resolveFrom(accountId: number, email: string): string {
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) return mainFromKey();
    const wanted = email.trim().toLowerCase();
    const ident =
      acc.identities.find((i) => i.email.trim().toLowerCase() === wanted) ??
      acc.identities.find((i) => i.isDefault) ??
      acc.identities[0];
    return ident ? `${acc.id}:${ident.id}` : defaultFromKey();
  }

  /**
   * Live prefill for an already-open compose window (its onMount will not run
   * again): the main process pushes it. Attached in onMount; cleaned up in
   * onDestroy.
   */
  let prefillUnlisten: (() => void) | null = null;

  function listenPrefill() {
    prefillUnlisten = listen<Prefill>('app://compose-prefill', (p) => {
      if (!p) return;
      // A new message (a mailto: link, Reply, Forward, Continue draft) never
      // replaces one being written without asking (files only join it).
      if (p.mode !== 'attach' && isDirty()) {
        pendingPrefill = p;
        return;
      }
      takeLivePrefill(p);
    });
  }
  onDestroy(() => prefillUnlisten?.());

  /**
   * Fill the open window with a live prefill. The prefilled form is the new
   * "unchanged" state - except for added files, which join a message that may
   * hold unsaved work (the close guard must still protect it).
   */
  function takeLivePrefill(p: Prefill) {
    applyPrefill(p);
    if (p.mode !== 'attach') void takeBaseline();
  }

  /**
   * A new message that arrived while this one held unsaved changes: it waits
   * for the user's answer in the "open the new message instead?" dialog.
   */
  let pendingPrefill = $state<Prefill | null>(null);

  /**
   * "Keep writing": the new message is dropped, this one stays as it is.
   */
  function keepCurrentMessage() {
    pendingPrefill = null;
  }

  /**
   * "Save as draft": save this message, then open the new one. A failed save
   * keeps this message (its error shows) and drops the new one.
   */
  async function saveThenReplace() {
    const next = pendingPrefill;
    pendingPrefill = null;
    if (!next) return;
    const saved = await storeDraft();
    savingDraft = false;
    if (saved) takeLivePrefill(next);
  }

  /**
   * "Discard": this message is dropped, the new one opens.
   */
  function discardAndReplace() {
    const next = pendingPrefill;
    pendingPrefill = null;
    if (next) takeLivePrefill(next);
  }

  /**
   * The form's content as one comparable value: From, the non-empty recipient
   * rows (kind + address), the subject, the body and the attached paths. The
   * body is read straight from the editor (not the debounced mirror), and an
   * "empty" Squire body (`<div><br></div>`) collapses to '' so the editor's own
   * placeholder markup never counts as a change.
   */
  function formSnapshot(): string {
    const body = editorRef?.getHtml() ?? bodyHtml;
    return JSON.stringify({
      from: fromValue,
      recipients: recipients
        .filter((r) => r.value.trim() !== '')
        .map((r) => [r.kind, r.value.trim()]),
      subject,
      body: bodyIsEmpty(body) ? '' : body,
      attachments: attachments.map((a) => a.path),
    });
  }

  /**
   * The snapshot taken once the form is filled (a blank message, or a prefill -
   * continued draft / reply / forward - after the editor has seeded its body).
   * Any difference from it is an unsaved change. Null until taken, which reads
   * as "not dirty" so a close during startup is never blocked.
   */
  let baseline: string | null = null;

  async function takeBaseline() {
    await tick(); // let the editor mount / apply the prefill body first
    baseline = formSnapshot();
  }

  function isDirty(): boolean {
    return baseline !== null && formSnapshot() !== baseline;
  }

  /**
   * Guard against losing an unsent message: when the window is closed
   * (title-bar ✕ or the window manager) after ANY change to the form (From,
   * To/Cc, subject, body, an attachment) that has not been sent or saved, the
   * main process holds the close and asks this page
   * (app://compose-close-requested); a dirty form asks for confirmation. Send /
   * Save Draft close with closeWindow(), past it.
   */
  let confirmClose = $state(false);
  let closeUnlisten: (() => void) | null = null;

  function listenClose() {
    closeUnlisten = listen('app://compose-close-requested', () => {
      if (!isDirty())
        closeWindow(); // nothing changed - let it close
      else confirmClose = true;
    });
  }
  onDestroy(() => closeUnlisten?.());

  /**
   * "Keep editing" on the confirmation: the window stays (and so does the main
   * window, when its close was what asked).
   */
  function keepEditing() {
    confirmClose = false;
    void mailBridge()?.composeCloseCancelled?.();
  }

  /**
   * "Discard" on the confirmation: force the window shut past the guard.
   */
  function discardAndClose() {
    confirmClose = false;
    closeWindow();
  }

  /**
   * Window keys: Esc closes the contact picker first (it sits above
   * everything), otherwise fall through to the discard-confirmation handling.
   */
  function onWindowKey(e: KeyboardEvent) {
    if (rowsRef?.windowKey(e)) return;
    if (pendingPrefill && e.key === 'Escape') {
      // Esc keeps the message being written.
      e.preventDefault();
      keepCurrentMessage();
      return;
    }
    onCloseConfirmKey(e);
  }

  /**
   * Esc cancels the confirmation, Enter confirms the discard.
   */
  function onCloseConfirmKey(e: KeyboardEvent) {
    if (!confirmClose) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      keepEditing();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      discardAndClose();
    }
  }

  onMount(async () => {
    listenClose();
    listenPrefill();
    const [prefill, list, stored] = await Promise.all([
      (mailBridge()?.takeComposePrefill?.() ?? Promise.resolve(null)) as Promise<Prefill | null>,
      invoke<Account[]>('accounts_list'),
      invoke<string | null>('settings_get', { key: 'mainFrom' }),
    ]);
    accounts = list ?? [];
    storedMainFrom = stored ?? null;
    // Preselect the main send-from chosen in Settings (an account or an alias).
    // A prefill may then pick its own.
    fromValue = mainFromKey();
    if (prefill) applyPrefill(prefill);
    await takeBaseline();
  });

  /**
   * The main send-from chosen in Settings > Accounts > Main account (the
   * `mainFrom` setting, read when the window opens).
   */
  let storedMainFrom: string | null = null;

  /**
   * The main send-from (an account or an alias) if it still exists; otherwise
   * the first account's default identity.
   */
  function mainFromKey(): string {
    return storedMainFrom && fromKeyExists(storedMainFrom) ? storedMainFrom : defaultFromKey();
  }

  /**
   * "<accountId>:<identityId>" -> is that identity still present?
   */
  function fromKeyExists(key: string): boolean {
    const [aid, iid] = key.split(':');
    return accounts.some(
      (a) => String(a.id) === aid && a.identities.some((i) => String(i.id) === iid),
    );
  }

  /**
   * The first account's default identity (its own default, else its first).
   */
  function defaultFromKey(): string {
    const a = accounts[0];
    if (!a) return '';
    const def = a.identities.find((i) => i.isDefault) ?? a.identities[0];
    return def ? `${a.id}:${def.id}` : '';
  }

  /**
   * "Display Name <email>" when a display name is set, else the bare address.
   */
  function fromLabel(ident: Identity): string {
    const name = ident.displayName.trim();
    return name ? `${name} <${ident.email}>` : ident.email;
  }
</script>

<svelte:window onkeydown={onWindowKey} />

<div class="compose" class:busy>
  {#if accounts.length === 0}
    <p class="compose-empty">
      {context.t(
        'No accounts configured yet.',
        "Aucun compte configuré pour l'instant.",
        'Noch keine Konten eingerichtet.',
        'Aún no hay cuentas configuradas.',
        'アカウントはまだ設定されていません。',
      )}
    </p>
  {:else}
    <div class="compose-field from-row">
      <label for="compose-from">{context.t('From:', 'De :', 'Von:', 'De:', '差出人：')}</label>
      <select id="compose-from" bind:value={fromValue}>
        {#each accounts as account (account.id)}
          <optgroup label={account.name}>
            {#each account.identities as ident (ident.id)}
              <option value={`${account.id}:${ident.id}`}>{fromLabel(ident)}</option>
            {/each}
          </optgroup>
        {/each}
      </select>
      <button class="compose-btn save-draft" disabled={!canSaveDraft} onclick={saveDraft}
        >{savingDraft
          ? context.t('Saving…', 'Enregistrement…', 'Wird gespeichert…', 'Guardando…', '保存中…')
          : context.t(
              'Save draft',
              'Enregistrer le brouillon',
              'Entwurf speichern',
              'Guardar borrador',
              '下書きを保存',
            )}</button
      >
      <button class="compose-btn send" disabled={!canSend} onclick={sendMessage}
        >{sending
          ? context.t('Sending…', 'Envoi…', 'Wird gesendet…', 'Enviando…', '送信中…')
          : context.t('Send', 'Envoyer', 'Senden', 'Enviar', '送信')}</button
      >
    </div>

    {#if sendError}
      <div class="send-error" role="alert">
        <span
          >{errorAction === 'draft'
            ? context.t(
                `Could not save the draft: ${sendError}`,
                `Impossible d'enregistrer le brouillon : ${sendError}`,
                `Der Entwurf konnte nicht gespeichert werden: ${sendError}`,
                `No se pudo guardar el borrador: ${sendError}`,
                `下書きを保存できませんでした：${sendError}`,
              )
            : context.t(
                `Could not send the message: ${sendError}`,
                `Impossible d'envoyer le message : ${sendError}`,
                `Die Nachricht konnte nicht gesendet werden: ${sendError}`,
                `No se pudo enviar el mensaje: ${sendError}`,
                `メッセージを送信できませんでした：${sendError}`,
              )}</span
        >
        <button
          type="button"
          onclick={() => (sendError = '')}
          aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
        >
      </div>
    {/if}

    <RecipientRows bind:this={rowsRef} bind:recipients autofocusFirst={!focusEditor} />

    <div class="compose-field">
      <label for="compose-subject"
        >{context.t('Subject:', 'Objet :', 'Betreff:', 'Asunto:', '件名：')}</label
      >
      <input id="compose-subject" type="text" bind:value={subject} />
    </div>

    <ComposeEditor
      bind:this={editorRef}
      onhtml={(h) => (bodyHtml = h)}
      initialHtml={initialBodyHtml}
      {remoteImages}
      autofocus={focusEditor}
      onAttach={pickAttachments}
    />

    {#if attachError}
      <div class="attach-error" role="alert">
        <span>{attachError}</span>
        <button
          type="button"
          onclick={() => (attachError = '')}
          aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}>✕</button
        >
      </div>
    {/if}

    <!-- The attachment strip: one removable chip per attached file. Sits below
         the body since attachments are separate MIME parts, not body content.
    -->
    {#if attachments.length > 0}
      <div class="attach-strip">
        {#each attachments as att (att.path)}
          <span class="attach-chip">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path
                d="M21 11l-8.5 8.5a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"
              />
            </svg>
            <span class="attach-name" use:tip={att.name}>{att.name}</span>
            <span class="attach-size">{formatSize(context, att.size)}</span>
            <button
              type="button"
              class="attach-remove"
              aria-label={context.t(
                'Remove attachment',
                'Retirer la pièce jointe',
                'Anhang entfernen',
                'Quitar archivo adjunto',
                '添付ファイルを削除',
              )}
              onclick={() => removeAttachment(att.path)}>✕</button
            >
          </span>
        {/each}
      </div>
    {/if}
  {/if}
</div>

{#if confirmClose}
  <!-- Confirm before discarding an unsent, unsaved message (title-bar ✕ / WM
       close after any change to the form - see isDirty). Backdrop is inert -
       only the two buttons / Esc / Enter act, so a stray click cannot throw the
       message away. -->
  <div class="confirm-backdrop"></div>
  <div class="confirm-box" role="dialog" aria-modal="true">
    <p class="confirm-msg">
      {context.t(
        'This message has not been sent or saved as a draft. Close it and discard your changes?',
        "Ce message n'a été ni envoyé ni enregistré comme brouillon. Le fermer et abandonner vos changements?",
        'Diese Nachricht wurde weder gesendet noch als Entwurf gespeichert. Schließen und deine Änderungen verwerfen?',
        'Este mensaje no se ha enviado ni guardado como borrador. ¿Cerrarlo y descartar tus cambios?',
        'このメッセージは送信も下書き保存もされていません。閉じて変更を破棄しますか？',
      )}
    </p>
    <div class="confirm-actions">
      <button class="confirm-cancel" onclick={keepEditing}
        >{context.t(
          'Keep editing',
          'Continuer la rédaction',
          'Weiter bearbeiten',
          'Seguir editando',
          '編集を続ける',
        )}</button
      >
      <button class="confirm-discard" onclick={discardAndClose}
        >{context.t('Discard', 'Abandonner', 'Verwerfen', 'Descartar', '破棄')}</button
      >
    </div>
  </div>
{/if}

{#if pendingPrefill}
  <!-- A new message arrived (a mailto: link, Reply, Forward, Continue draft)
       while this one holds unsaved changes - see listenPrefill. Like the close
       guard: the backdrop is inert, only the buttons / Esc act. -->
  <div class="confirm-backdrop"></div>
  <div class="confirm-box" role="dialog" aria-modal="true" data-testid="compose-replace">
    <p class="confirm-msg">
      {context.t(
        'This message has not been sent or saved as a draft. Open the new message instead?',
        "Ce message n'a été ni envoyé ni enregistré comme brouillon. Ouvrir le nouveau message à la place?",
        'Diese Nachricht wurde weder gesendet noch als Entwurf gespeichert. Stattdessen die neue Nachricht öffnen?',
        'Este mensaje no se ha enviado ni guardado como borrador. ¿Abrir el nuevo mensaje en su lugar?',
        'このメッセージは送信も下書き保存もされていません。代わりに新しいメッセージを開きますか？',
      )}
    </p>
    <div class="confirm-actions">
      <button class="confirm-cancel" onclick={keepCurrentMessage}
        >{context.t(
          'Keep writing',
          'Continuer la rédaction',
          'Weiterschreiben',
          'Seguir escribiendo',
          '作成を続ける',
        )}</button
      >
      {#if canSaveDraft}
        <button class="confirm-cancel" onclick={() => void saveThenReplace()}
          >{context.t(
            'Save as draft',
            'Enregistrer comme brouillon',
            'Als Entwurf speichern',
            'Guardar como borrador',
            '下書きとして保存',
          )}</button
        >
      {/if}
      <button class="confirm-discard" onclick={discardAndReplace}
        >{context.t('Discard', 'Abandonner', 'Verwerfen', 'Descartar', '破棄')}</button
      >
    </div>
  </div>
{/if}

<style lang="scss">
  .compose {
    height: 100%;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 14px;
    background: var(--color-bg);
    color: var(--color-text);

    // While a send / save-draft is in flight the pointer shows the "busy"
    // cursor everywhere, matching the main window's busy cursor - a catch-all
    // cue on top of the "Sending..." / "Saving..." button labels. The
    // `*:disabled` arm is needed because sending disables the Send / Save
    // buttons, and a bare `:disabled { cursor: default }` would otherwise win
    // over `.busy *` (equal specificity, later in source) and drop the cursor
    // back to an arrow.
    &.busy,
    &.busy *,
    &.busy *:disabled {
      cursor: progress;
    }
  }

  .compose-empty {
    margin: 0;
    font-size: 0.9rem;
    color: var(--color-text-muted);
  }

  // One labelled control row: a fixed "From:" label, then the flexible select.
  // Global, anchored on the column (same weight as a scoped rule), so the
  // recipient rows (RecipientRows.svelte) wear it too.
  :global {
    .compose .compose-field {
      display: flex;
      align-items: center;
      gap: 8px;

      label {
        flex: none;
        // Match the To/Cc selector width so the From value and the recipient
        // inputs start at the same x.
        width: 64px;
        font-size: 0.82rem;
        // Same colour as the To/Cc selector text, not the muted label grey.
        color: var(--color-text);
      }

      // The flexible value control (From select, recipient / subject inputs).
      select,
      input {
        flex: 1;
        min-width: 0;
        padding: 0.15rem 0.4rem;
        font-size: 0.82rem;
        background: var(--color-surface);
        color: var(--color-text);
        border: 1px solid var(--color-border-strong);
        border-radius: 6px;
      }

      // The focused control (the From select, a recipient or subject input)
      // reads as the active one: the page background + an accent border.
      select:focus,
      input:focus {
        outline: none;
        background: var(--color-bg);
        border-color: var(--color-accent-dark);
      }

      select {
        cursor: pointer;
      }
    }
  }

  // The From row also carries the primary actions (Save draft + Send) on its
  // right, so the select flexes and the buttons sit at the end.
  .compose-btn {
    flex: none;
    // Match the From dropdown height rather than a taller fixed padding.
    align-self: stretch;
    padding: 0 0.7rem;
    font-size: 0.8rem;
    font-weight: 500;
    border-radius: 6px;
    border: 1px solid var(--color-border-strong);
    cursor: pointer;

    &:disabled {
      opacity: 0.45;
      cursor: default;
    }
  }

  // Save draft: quiet secondary action.
  .save-draft {
    background: var(--color-hover);
    color: var(--color-text);

    &:hover:not(:disabled) {
      background: var(--color-select);
      border-color: var(--color-accent);
      color: var(--color-heading);
    }
  }

  // Send: the primary action, lifted to the same blue as the "+ New Message"
  // button in the main window so it reads as the obvious main action.
  .send {
    font-weight: 600;
    background: var(--color-action);
    border-color: var(--color-action);
    color: var(--color-action-text);

    &:hover:not(:disabled) {
      background: var(--color-action-hover);
      border-color: var(--color-action-hover);
      color: var(--color-action-text);
    }
  }

  // A failed send. Dismissable; sits under the From/actions row.
  .send-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px 6px 10px;
    font-size: 0.8rem;
    color: var(--color-error);
    background: var(--color-surface);
    border: 1px solid var(--color-error);
    border-radius: 6px;

    span {
      flex: 1;
      min-width: 0;
    }

    button {
      flex: none;
      width: 20px;
      height: 20px;
      padding: 0;
      font-size: 0.75rem;
      line-height: 1;
      color: var(--color-text-muted);
      background: transparent;
      border: 1px solid transparent;
      border-radius: 4px;
      cursor: pointer;

      &:hover {
        color: var(--color-text);
        background: var(--color-hover);
      }
    }
  }

  // A failed attach (picker/backend error). Dismissable.
  .attach-error {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px 5px 10px;
    font-size: 0.78rem;
    color: var(--color-error);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 6px;

    span {
      flex: 1;
      min-width: 0;
    }

    button {
      flex: none;
      width: 20px;
      height: 20px;
      padding: 0;
      font-size: 0.75rem;
      line-height: 1;
      color: var(--color-text-muted);
      background: transparent;
      border: 1px solid transparent;
      border-radius: 4px;
      cursor: pointer;

      &:hover {
        color: var(--color-text);
        background: var(--color-hover);
      }
    }
  }

  // The attachment strip below the body: wrapping row of chips, capped in
  // height so a long list scrolls rather than pushing the layout.
  .attach-strip {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    max-height: 84px;
    overflow-y: auto;
  }

  // One attached file: paperclip + name (elided) + size + remove. Wears the
  // editor toolbar's "Attach a file" button colours (blue outline + blue text)
  // so a chip reads as the result of that button.
  .attach-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 260px;
    padding: 3px 6px 3px 8px;
    font-size: 0.78rem;
    color: var(--color-attach);
    background: var(--color-bg);
    border: 1px solid var(--color-attach);
    border-radius: 6px;

    svg {
      flex: none;
      width: 13px;
      height: 13px;
      color: var(--color-attach);
    }
  }

  .attach-name {
    font-weight: 600;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .attach-size {
    flex: none;
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .attach-remove {
    flex: none;
    width: 18px;
    height: 18px;
    padding: 0;
    font-size: 0.72rem;
    line-height: 1;
    color: var(--color-attach);
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    cursor: pointer;

    &:hover {
      color: var(--color-action-text);
      background: var(--color-action);
    }
  }

  // Discard-on-close confirmation. Same shape as the main window's confirm
  // dialogs (backdrop + centred box), themed with the shared tokens.
  .confirm-backdrop {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    background: rgba(0, 0, 0, 0.45);
    z-index: 50;
  }

  .confirm-box {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 51;
    width: min(420px, calc(100vw - 48px));
    padding: 18px 20px 16px;
    background: var(--color-surface);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 10px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
  }

  .confirm-msg {
    margin: 0 0 16px;
    font-size: 0.9rem;
    line-height: 1.4;
  }

  .confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;

    button {
      padding: 0.4rem 0.9rem;
      border-radius: 6px;
      font-size: 0.85rem;
      cursor: pointer;
    }

    .confirm-cancel {
      background: transparent;
      border: 1px solid var(--color-border-strong);
      color: var(--color-text);

      &:hover {
        background: var(--color-hover);
      }
    }

    // Discarding loses the message, so it wears the destructive red.
    .confirm-discard {
      background: var(--color-error);
      border: 1px solid var(--color-error);
      color: var(--color-on-error);

      &:hover {
        background: var(--color-error-dark);
        border-color: var(--color-error-dark);
        color: var(--color-on-error);
      }
    }
  }
</style>
