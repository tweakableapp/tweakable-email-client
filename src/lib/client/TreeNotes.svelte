<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<!--============================================================================
TreeNotes.svelte - the feedback notes under the folder tree: an import in
progress, the sync status (the current step while running, with a Stop button,
then the outcome), a
green "done" confirmation, a queued action that finally failed, and one note per
account whose sync failed. Set off from the tree by a separator line, and only
while there is one.
=============================================================================-->
<script lang="ts">
  import { getAppContext } from '$lib/common/context.svelte';

  const context = getAppContext();
  const {
    importStatus,
    syncStatus,
    syncing,
    syncStopping,
    onstopsync,
    doneNotice,
    opError,
    failures,
  }: {
    importStatus: string;
    syncStatus: string;
    syncing: boolean;
    syncStopping: boolean;
    onstopsync: () => void;
    doneNotice: string;
    opError: string;
    failures: { accountId: number; accountName: string; error: string }[];
  } = $props();
</script>

{#if importStatus || syncStatus || doneNotice || opError || failures.length}
  <div class="tree-notes">
    <!-- An import in progress, the sync's current step (then its outcome), a
       "done" confirmation, a failed queued action, and one line per account
       whose sync failed (an unreachable server or an authorization that needs
       redoing must not be silent). -->
    {#if importStatus}
      <p class="tree-note sync-status busy">
        <span class="btn-spinner" aria-hidden="true"></span>
        <span class="note-text">{importStatus}</span>
      </p>
    {/if}
    {#if syncStatus}
      <p class="tree-note sync-status" class:busy={syncing}>
        {#if syncing}<span class="btn-spinner" aria-hidden="true"></span>{/if}
        <span class="note-text">{syncStatus}</span>
        {#if syncing}
          <!-- Ends this update run (the account being polled is dropped, the
             rest skipped). -->
          <button class="note-stop" disabled={syncStopping} onclick={onstopsync}
            >{context.t('Stop', 'Arrêter', 'Stoppen', 'Detener', '中止')}</button
          >
        {/if}
      </p>
    {/if}
    {#if doneNotice}
      <p class="tree-note done-notice">
        <svg
          class="note-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
        <span class="note-text">{doneNotice}</span>
      </p>
    {/if}
    {#if opError}
      <p class="tree-note op-error">
        <svg
          class="note-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <span class="note-text">{opError}</span>
      </p>
    {/if}
    {#each failures as failure (failure.accountId)}
      <p class="tree-note sync-error">
        <svg
          class="note-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
        <span class="note-text"><strong>{failure.accountName}</strong>: {failure.error}</span>
      </p>
    {/each}
  </div>
{/if}

<style lang="scss">
  // Deliberately quiet notes - small soft-tinted cards with a leading glyph,
  // never a loud banner - but set apart from the tree so they read as status.
  // The notes block: a separator line between it and the folder tree above.
  .tree-notes {
    margin-top: 10px;
    padding-bottom: 2px;
    border-top: 1px solid var(--color-border);
  }

  .tree-note {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    // 3px less on the right: the panel's 8px divider strip (.left
    // padding-right) draws its line 3px in from its inner edge, so 7px here
    // leaves the same 10px to that line as on the left.
    margin: 8px 7px 0 10px;
    padding: 5px 9px;
    font-size: 0.75rem;
    line-height: 1.4;
    border-radius: 6px;
    border: 1px solid transparent;
    overflow-wrap: anywhere;

    & + .tree-note {
      margin-top: 5px;
    }
  }

  // The leading glyph (check / warning), centred on the first line.
  .note-icon {
    flex: none;
    width: 12px;
    height: 12px;
    margin-top: 0.15em;
  }

  .note-text {
    min-width: 0;
  }

  // The sync status: a faint grey wash, muted text; slightly darker while busy.
  .sync-status {
    color: var(--color-text-muted);
    background: color-mix(in srgb, var(--color-text) 4%, transparent);

    &.busy {
      color: var(--color-text);
    }

    // The spinner reuses the button spinner's ring + spin, sized to the glyph.
    .btn-spinner {
      flex: none;
      width: 10px;
      height: 10px;
      margin: 0.2em 0 0;
      border-width: 1.5px;
      opacity: 0.7;
    }
  }

  // The running sync's Stop button: small and quiet, pushed to the note's right
  // edge (the global button look is reset here).
  .note-stop {
    flex: none;
    margin: -1px -4px -1px auto;
    padding: 0 7px;
    font-size: 0.7rem;
    font-weight: 500;
    line-height: 1.6;
    color: var(--color-text);
    background: transparent;
    border: 1px solid color-mix(in srgb, var(--color-text) 25%, transparent);
    border-radius: 4px;

    &:hover:not(:disabled) {
      background: color-mix(in srgb, var(--color-text) 8%, transparent);
      border-color: color-mix(in srgb, var(--color-text) 40%, transparent);
    }
  }

  // The "done" confirmation (a saved draft or message, a finished import): the
  // same note, softly green.
  .done-notice {
    color: var(--color-success);
    background: color-mix(in srgb, var(--color-success) 8%, transparent);
    border-color: color-mix(in srgb, var(--color-success) 20%, transparent);
  }

  // A failure - a queued action (delete, move, read / unread) that finally
  // failed, or an account whose sync failed: softly red, with the account name
  // in bold.
  // Non-blocking on purpose - the next sync reconciles a queued action.
  .op-error,
  .sync-error {
    color: color-mix(in srgb, var(--color-error) 85%, var(--color-text));
    background: color-mix(in srgb, var(--color-error) 6%, transparent);
    border-color: color-mix(in srgb, var(--color-error) 20%, transparent);
  }
  .sync-error strong {
    font-weight: 600;
  }
</style>
