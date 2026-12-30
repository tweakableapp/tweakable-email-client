<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
RecipientRows.svelte - the compose window's recipients: one row each (the first
is the fixed "To", the others a To / Cc selector), "+" at the end of the last
row adds one, ✕ removes one. Each address input has its address-book picker (the
book icon inside it: a small dialog of the local contacts with a quick filter),
a type-ahead menu of matching contacts, and a hover card (a known contact's
name + notes).

`recipients` is bound: the page reads them to send / save a draft and replaces
them from a prefill (rows built with `newRecipient`). `windowKey(e)` is the
page's window-key hook: while the picker is open, Esc closes it and every key
stops there. The rows sit in the page's `.compose` column and wear its
`.compose-field` look (the page's `.compose .compose-field` rules).
=============================================================================-->
<script module lang="ts">
  export type RecipientKind = 'to' | 'cc';
  /**
   * `key` is a stable local id for the {#each}.
   */
  export type Recipient = { key: number; kind: RecipientKind; value: string };

  let recipKeySeq = 0;

  export function newRecipient(kind: RecipientKind, value: string): Recipient {
    return { key: ++recipKeySeq, kind, value };
  }
</script>

<script lang="ts">
  import { onMount } from 'svelte';
  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke } from '$lib/client/backend';

  const context = getAppContext();

  let {
    recipients = $bindable(),
    /* eslint-disable-next-line prefer-const --
       read-only; the `let` is for the $bindable above */
    autofocusFirst,
  }: {
    recipients: Recipient[];
    /**
     * Focus the first row's input when it mounts (false: a reply puts the caret
     * in the editor).
     */
    autofocusFirst: boolean;
  } = $props();

  function addRecipient() {
    recipients = [...recipients, newRecipient('to', '')];
  }

  function removeRecipient(key: number) {
    // The first row is the fixed To and is never removable.
    if (recipients[0]?.key === key) return;
    recipients = recipients.filter((r) => r.key !== key);
  }

  /**
   * Address-book picker (the book icon inside a recipient input). A small
   * modal listing the local contacts with a quick filter; double-clicking one
   * drops its email into the row that opened it.
   */
  type Contact = { id: number; displayName: string; email: string; notes: string };
  let contacts = $state<Contact[]>([]);
  let pickerOpen = $state(false);
  /**
   * the recipient row that opened it
   */
  let pickerRowKey = $state<number | null>(null);
  let pickerFilter = $state('');

  /**
   * The contacts matching the filter (name or email, case-insensitive). The
   * backend already returns them sorted, so the order is preserved.
   */
  const filteredContacts = $derived.by(() => {
    const q = pickerFilter.trim().toLowerCase();
    if (!q) return contacts;
    return contacts.filter(
      (c) => c.displayName.toLowerCase().includes(q) || c.email.toLowerCase().includes(q),
    );
  });

  /**
   * Lowercased-email -> contact, for the hover lookup over a "To"/"Cc" address.
   */
  const contactByEmail = $derived.by(() => {
    /* eslint-disable-next-line svelte/prefer-svelte-reactivity --
       built fresh each derivation and returned, not mutated as reactive
       state */
    const m = new Map<string, Contact>();
    for (const c of contacts) m.set(c.email.trim().toLowerCase(), c);
    return m;
  });

  async function loadContacts() {
    const list = await invoke<Contact[]>('contacts_list');
    if (list) contacts = list;
  }

  async function openContactPicker(rowKey: number) {
    pickerRowKey = rowKey;
    pickerFilter = '';
    pickerOpen = true;
    // Re-read each time so a contact added since the window opened shows up.
    await loadContacts();
  }

  function closePicker() {
    pickerOpen = false;
    pickerRowKey = null;
  }

  /**
   * Put the chosen contact's email into the row that opened the picker, then
   * close.
   */
  function pickContact(c: Contact) {
    if (pickerRowKey !== null) {
      recipients = recipients.map((r) => (r.key === pickerRowKey ? { ...r, value: c.email } : r));
    }
    closePicker();
  }

  /**
   * Hover popover over a recipient address that matches a known contact: shows
   * its display name and notes. Anchored under the hovered input, clamped to
   * the window's right edge (the popover is at most POP_W wide).
   */
  const POP_W = 320;
  let hoverPop = $state<{ name: string; notes: string; left: number; top: number } | null>(null);

  function onRecipientEnter(e: MouseEvent, value: string) {
    const c = contactByEmail.get(value.trim().toLowerCase());
    const name = c?.displayName.trim() ?? '';
    const notes = c?.notes.trim() ?? '';
    // Nothing worth showing beyond the address itself -> no popover.
    if (!c || (!name && !notes)) {
      hoverPop = null;
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - POP_W - 8));
    hoverPop = { name, notes, left, top: rect.bottom + 4 };
  }

  function hideRecipientPop() {
    hoverPop = null;
  }

  // Inline autocomplete over a recipient input, sourced from the address book
  // (contacts only). As you type in a "To"/"Cc" field a menu of matching
  // contacts drops under it; ↑/↓ moves the highlight, Enter / Tab / click drops
  // the chosen address into that row, Esc dismisses it. This is the type-ahead
  // twin of the address-book icon's modal picker - same data, no modal.
  /**
   * most suggestions shown at once
   */
  const AC_MAX = 8;
  /**
   * the row whose menu is open
   */
  let acRowKey = $state<number | null>(null);
  /**
   * highlighted suggestion
   */
  let acIndex = $state(0);

  /**
   * Contacts whose name or email contains the query (case-insensitive), capped.
   */
  function contactMatches(query: string): Contact[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return contacts
      .filter((c) => c.displayName.toLowerCase().includes(q) || c.email.toLowerCase().includes(q))
      .slice(0, AC_MAX);
  }

  /**
   * The suggestions for the row whose menu is open. A single match that is
   * already the exact address typed is not worth a menu (the field is done), so
   * it collapses to nothing - which is also why picking one closes the menu.
   */
  const acSuggestions = $derived.by(() => {
    if (acRowKey === null) return [];
    const row = recipients.find((r) => r.key === acRowKey);
    if (!row) return [];
    const matches = contactMatches(row.value);
    if (
      matches.length === 1 &&
      matches[0].email.trim().toLowerCase() === row.value.trim().toLowerCase()
    ) {
      return [];
    }
    return matches;
  });

  function acOpen(rowKey: number) {
    acRowKey = rowKey;
    acIndex = 0;
  }

  function acClose() {
    acRowKey = null;
    acIndex = 0;
  }

  /**
   * Drop the chosen contact's email into its row and close the menu.
   */
  function acCommit(rowKey: number, c: Contact) {
    recipients = recipients.map((r) => (r.key === rowKey ? { ...r, value: c.email } : r));
    acClose();
  }

  /**
   * Keyboard on a recipient input while its menu is open: navigate / commit.
   * Tab commits the highlight but does NOT preventDefault, so focus still moves
   * to the next control (commit-and-advance, the usual type-ahead behaviour).
   */
  function acOnKey(e: KeyboardEvent, rowKey: number) {
    if (acRowKey !== rowKey) return;
    const sugg = acSuggestions;
    if (sugg.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      acIndex = (acIndex + 1) % sugg.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      acIndex = (acIndex - 1 + sugg.length) % sugg.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      acCommit(rowKey, sugg[Math.min(acIndex, sugg.length - 1)]);
    } else if (e.key === 'Tab') {
      acCommit(rowKey, sugg[Math.min(acIndex, sugg.length - 1)]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      acClose();
    }
  }

  /**
   * Window keys while the contact picker is open: Esc closes it, and every key
   * stops there (true).
   */
  export function windowKey(e: KeyboardEvent): boolean {
    if (!pickerOpen) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      closePicker();
    }
    return true;
  }

  /**
   * Give the first (fixed "To") recipient input focus as soon as the compose
   * window opens, so the user can type a recipient straight away. Applied only
   * to the first row's input; `active` is false on every other row.
   */
  function autofocus(node: HTMLInputElement, active: boolean) {
    if (active) node.focus();
  }

  // Load the address book so hovering a known recipient reveals its contact.
  onMount(() => void loadContacts());
</script>

<!-- Each row: a To/Cc selector (a fixed "To" on the first), the address input,
     ✕ (not on the first) and, on the last row, "+". -->
{#each recipients as r, i (r.key)}
  <div class="compose-field recipient-row">
    {#if i === 0}
      <!-- The first recipient is always To (fixed label, no Cc option). -->
      <span class="kind-fixed">{context.t('To:', 'À :', 'An:', 'Para:', '宛先：')}</span>
    {:else}
      <select
        class="kind-select"
        bind:value={r.kind}
        aria-label={context.t(
          'Recipient type',
          'Type de destinataire',
          'Empfängertyp',
          'Tipo de destinatario',
          '受信者の種類',
        )}
      >
        <option value="to">{context.t('To:', 'À :', 'An:', 'Para:', '宛先：')}</option>
        <option value="cc">{context.t('Cc:', 'Cc :', 'Cc:', 'CC:', 'CC：')}</option>
      </select>
    {/if}
    <!-- The address-book icon lives INSIDE the input (left), so the picker
         button reads as part of the rounded field. It is out of the Tab
         sequence (tabindex=-1) but stays mouse-clickable. -->
    <div class="recipient-input-wrap">
      <button
        class="recipient-book"
        tabindex="-1"
        aria-label={context.t(
          'Choose from address book',
          "Choisir dans le carnet d'adresses",
          'Aus dem Adressbuch auswählen',
          'Elegir de la libreta de direcciones',
          'アドレス帳から選択',
        )}
        onclick={() => openContactPicker(r.key)}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="5" y="3" width="15" height="18" rx="2" />
          <circle cx="12.5" cy="10" r="2.2" />
          <path d="M9 16c0-1.7 1.6-3 3.5-3s3.5 1.3 3.5 3" />
          <line x1="3" y1="7" x2="5" y2="7" />
          <line x1="3" y1="12" x2="5" y2="12" />
          <line x1="3" y1="17" x2="5" y2="17" />
        </svg>
      </button>
      <input
        class="recipient-input"
        type="text"
        bind:value={r.value}
        placeholder={context.t(
          'name@example.com',
          'nom@example.com',
          'name@example.com',
          'nombre@example.com',
          'name@example.com',
        )}
        role="combobox"
        aria-expanded={acRowKey === r.key && acSuggestions.length > 0}
        aria-controls="ac-list-{r.key}"
        aria-autocomplete="list"
        use:autofocus={i === 0 && autofocusFirst}
        onfocus={() => acOpen(r.key)}
        oninput={() => acOpen(r.key)}
        onblur={acClose}
        onkeydown={(e) => acOnKey(e, r.key)}
        onmouseenter={(e) => onRecipientEnter(e, r.value)}
        onmouseleave={hideRecipientPop}
      />
      {#if acRowKey === r.key && acSuggestions.length > 0}
        <!-- Type-ahead menu. A suggestion's onmousedown preventDefaults so the
             input keeps focus (no blur-then-close race); it commits on that
             mousedown. onmouseenter tracks the highlight to the pointer. -->
        <ul class="ac-list" id="ac-list-{r.key}" role="listbox">
          {#each acSuggestions as c, si (c.id)}
            <li
              class="ac-item"
              class:active={si === acIndex}
              role="option"
              aria-selected={si === acIndex}
              onmousedown={(e) => {
                e.preventDefault();
                acCommit(r.key, c);
              }}
              onmouseenter={() => (acIndex = si)}
            >
              {#if c.displayName.trim()}
                <span class="ac-name">{c.displayName.trim()}</span>
                <span class="ac-email">{c.email}</span>
              {:else}
                <span class="ac-name">{c.email}</span>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
    {#if i !== 0}
      <button
        class="compose-icon remove"
        tabindex="-1"
        aria-label={context.t(
          'Remove recipient',
          'Retirer le destinataire',
          'Empfänger entfernen',
          'Quitar destinatario',
          '受信者を削除',
        )}
        onclick={() => removeRecipient(r.key)}>✕</button
      >
    {/if}
    {#if i === recipients.length - 1}
      <!-- "+" lives at the end of the last row (no separate add row). -->
      <button
        class="compose-icon add"
        tabindex="-1"
        aria-label={context.t(
          'Add recipient',
          'Ajouter un destinataire',
          'Empfänger hinzufügen',
          'Añadir destinatario',
          '宛先を追加',
        )}
        onclick={addRecipient}>+</button
      >
    {/if}
  </div>
{/each}

{#if pickerOpen}
  <!-- Address-book picker: filter box + contact list. A click on the backdrop
       closes it (non-destructive, unlike the discard confirm); double-clicking
       a contact drops its email into the row that opened the picker. -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="picker-backdrop" onclick={closePicker}></div>
  <div
    class="picker-box"
    role="dialog"
    aria-modal="true"
    aria-label={context.t(
      'Choose a contact',
      'Choisir un contact',
      'Kontakt auswählen',
      'Elegir un contacto',
      '連絡先を選択',
    )}
  >
    <div class="picker-head">
      <span class="picker-title"
        >{context.t(
          'Choose a contact',
          'Choisir un contact',
          'Kontakt auswählen',
          'Elegir un contacto',
          '連絡先を選択',
        )}</span
      >
      <button
        class="picker-close"
        aria-label={context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}
        onclick={closePicker}>✕</button
      >
    </div>
    <input
      class="picker-filter"
      type="text"
      placeholder={context.t(
        'Filter by name or email',
        'Filtrer par nom ou adresse',
        'Nach Name oder E-Mail filtern',
        'Filtrar por nombre o correo',
        '名前またはメールアドレスで絞り込み',
      )}
      bind:value={pickerFilter}
      use:autofocus={true}
    />
    {#if contacts.length === 0}
      <p class="picker-empty">
        {context.t(
          'Your address book is empty.',
          "Votre carnet d'adresses est vide.",
          'Dein Adressbuch ist leer.',
          'Tu libreta de direcciones está vacía.',
          'アドレス帳は空です。',
        )}
      </p>
    {:else if filteredContacts.length === 0}
      <p class="picker-empty">
        {context.t(
          'No matching contacts.',
          'Aucun contact correspondant.',
          'Keine passenden Kontakte.',
          'No hay contactos que coincidan.',
          '一致する連絡先はありません。',
        )}
      </p>
    {:else}
      <ul class="picker-list">
        {#each filteredContacts as c (c.id)}
          <li ondblclick={() => pickContact(c)}>
            <span class="picker-name"
              >{c.displayName.trim() ||
                context.t(
                  '(no name)',
                  '(sans nom)',
                  '(ohne Namen)',
                  '(sin nombre)',
                  '（名前なし）',
                )}</span
            >
            <span class="picker-email">{c.email}</span>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

{#if hoverPop}
  <!-- Hover card for a recipient address that matches a contact: its display
       name and notes. Inert (pointer-events: none) so it never eats the hover.
  -->
  <div class="contact-pop" style="left: {hoverPop.left}px; top: {hoverPop.top}px">
    {#if hoverPop.name}
      <div class="contact-pop-name">{hoverPop.name}</div>
    {/if}
    {#if hoverPop.notes}
      <div class="contact-pop-notes">{hoverPop.notes}</div>
    {/if}
  </div>
{/if}

<style lang="scss">
  // The compose page's busy cursor (`.compose.busy`) over the rows too.
  :global(.compose.busy .recipient-row),
  :global(.compose.busy .recipient-row *),
  :global(.compose.busy .recipient-row *:disabled) {
    cursor: progress;
  }

  // A recipient row reuses .compose-field, but the leading control is a narrow
  // To/Cc selector (in the label's place) rather than a fixed label.
  .recipient-row {
    .kind-select {
      flex: none;
      width: 64px;
    }

    // The fixed "To" label on the first row, sized like the label column so the
    // address input lines up with the From/Subject inputs above and below.
    .kind-fixed {
      flex: none;
      width: 64px;
      padding: 0.25rem 0.45rem;
      font-size: 0.82rem;
      color: var(--color-text);
    }

    // Wraps the in-input address-book icon + the address input. Takes the row's
    // flexible slot; the input inside fills it.
    .recipient-input-wrap {
      position: relative;
      flex: 1;
      min-width: 0;
      display: flex;
    }

    // The address-book icon sitting inside the input's left edge, over its
    // rounded corner - transparent, so the input's border/background shows
    // through and it reads as part of the field.
    .recipient-book {
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      z-index: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 1.9rem;
      padding: 0;
      background: transparent;
      border: none;
      border-radius: 6px 0 0 6px;
      color: var(--color-text-muted);
      cursor: pointer;

      svg {
        width: 15px;
        height: 15px;
      }

      &:hover {
        color: var(--color-text);
      }
    }

    // Leave room on the left for the in-input icon (overrides the shared
    // input padding's left value only).
    .recipient-input {
      padding-left: 1.9rem;
    }

    // The inline autocomplete menu, dropped under the input (absolute within
    // the position:relative wrap, so it tracks the field's width and overlays
    // the rows below it).
    .ac-list {
      position: absolute;
      top: 100%;
      left: 0;
      right: 0;
      z-index: 40;
      margin: 2px 0 0;
      padding: 3px;
      max-height: 220px;
      overflow-y: auto;
      list-style: none;
      background: var(--color-surface);
      border: 1px solid var(--color-border-strong);
      border-radius: 6px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
      user-select: none;
    }

    .ac-item {
      display: flex;
      align-items: baseline;
      gap: 10px;
      padding: 0.3rem 0.45rem;
      border-radius: 4px;
      cursor: pointer;

      &.active {
        background: var(--color-select);
      }
    }

    .ac-name {
      flex: none;
      max-width: 55%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.82rem;
    }

    .ac-email {
      flex: 1 1 0;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.78rem;
      color: var(--color-text-muted);
    }
  }

  // Square icon buttons at the end of a recipient row (remove ✕, add +).
  // Override the global filled-button look with a quiet outlined one.
  .compose-icon {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    // Match the height of the row's input / select rather than a fixed size.
    align-self: stretch;
    padding: 0;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid var(--color-border-strong);
    border-radius: 6px;
    cursor: pointer;

    &:hover:not(:disabled) {
      color: var(--color-text);
      border-color: var(--color-accent);
      background: var(--color-hover);
    }

    &:disabled {
      opacity: 0.4;
      cursor: default;
    }
  }

  // The "+" add button at the end of the last recipient row.
  .compose-icon.add {
    font-size: 1.05rem;
    line-height: 1;
  }

  // Address-book contact picker (opened from a recipient row's book icon).
  .picker-backdrop {
    position: fixed;
    // Below the 32px titlebar: its window controls + the Assistant button stay
    // reachable.
    inset: 32px 0 0 0;
    background: rgba(0, 0, 0, 0.45);
    z-index: 60;
  }

  .picker-box {
    position: fixed;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    z-index: 61;
    display: flex;
    flex-direction: column;
    width: min(420px, calc(100vw - 48px));
    max-height: min(70vh, 560px);
    padding: 12px 14px 14px;
    background: var(--color-surface);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 10px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.35);
  }

  .picker-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 10px;
  }

  .picker-title {
    font-size: 0.9rem;
    font-weight: 600;
    color: var(--color-heading);
  }

  .picker-close {
    flex: none;
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    padding: 0;
    background: transparent;
    color: var(--color-text-muted);
    border: 1px solid transparent;
    border-radius: 6px;
    cursor: pointer;

    &:hover {
      color: var(--color-text);
      background: var(--color-hover);
    }
  }

  .picker-filter {
    width: 100%;
    margin-bottom: 10px;
    font-size: 0.85rem;
  }

  .picker-empty {
    margin: 6px 2px;
    font-size: 0.85rem;
    color: var(--color-text-muted);
  }

  .picker-list {
    margin: 0;
    padding: 0;
    list-style: none;
    overflow-y: auto;
    // Custom scrollbar rules are global (app.scss); this just scrolls.
    user-select: none;

    li {
      display: flex;
      align-items: baseline;
      gap: 10px;
      padding: 0.4rem 0.5rem;
      border-radius: 6px;
      cursor: pointer;

      &:hover {
        background: var(--color-hover);
      }
    }

    .picker-name {
      flex: none;
      max-width: 45%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.88rem;
    }

    .picker-email {
      flex: 1 1 0;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 0.8rem;
      color: var(--color-text-muted);
    }
  }

  // Hover card over a recipient address that is a known contact.
  .contact-pop {
    position: fixed;
    z-index: 70;
    max-width: 320px;
    padding: 8px 10px;
    pointer-events: none; // never intercept the hover it describes
    background: var(--color-surface);
    color: var(--color-text);
    border: 1px solid var(--color-border-strong);
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
  }

  .contact-pop-name {
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--color-heading);
  }

  .contact-pop-notes {
    margin-top: 4px;
    font-size: 0.8rem;
    line-height: 1.4;
    color: var(--color-text-muted);
    // Preserve the note's own line breaks; wrap long lines / unbroken tokens.
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
