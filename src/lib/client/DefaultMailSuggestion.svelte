<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // DefaultMailSuggestion.svelte - the one-time "Open email links with this
  // app?" card of the main window. The page shows it once there is an
  // account and the app is not the default email app yet, until the user
  // answers (either button - remembered under SUGGEST_DEFAULT_MAIL_KEY).
  // Settings > Open with keeps the same button for later (defaultMailApp.ts).
  //============================================================================

  import { getAppContext } from '$lib/common/context.svelte';
  import { invoke } from './backend';
  import {
    type DefaultMailState,
    SUGGEST_DEFAULT_MAIL_KEY,
    defaultMailApp,
    defaultMailStatusText,
  } from './defaultMailApp';

  const { onclose }: { onclose: () => void } = $props();

  const context = getAppContext();

  /**
   * The answer to "Make it my default", shown in place of the question (null
   * until then).
   */
  let result = $state<DefaultMailState | null>(null);
  let busy = $state(false);

  function remember() {
    void invoke('settings_set', { key: SUGGEST_DEFAULT_MAIL_KEY, value: 'answered' });
  }

  async function makeDefault() {
    busy = true;
    remember();
    try {
      result = await defaultMailApp('set');
    } finally {
      busy = false;
    }
    // Done: the card leaves by itself. A Windows answer (pick the app in its
    // own page) stays until the user closes it.
    if (result.state === 'default') setTimeout(onclose, 2500);
  }

  function notNow() {
    remember();
    onclose();
  }
</script>

<div
  class="suggest"
  role="dialog"
  aria-labelledby="default-mail-title"
  data-testid="default-mail-suggestion"
>
  <h2 id="default-mail-title">
    {context.t(
      'Open email links with this app?',
      'Ouvrir les liens de courriel avec cette application ?',
    )}
  </h2>
  {#if result}
    {@const text = defaultMailStatusText(result)}
    <p class:ok={result.state === 'default'}>
      {#if result.state === 'default'}<span aria-hidden="true">✓</span>{/if}
      {context.t(text.en, text.fr)}
    </p>
    <div class="actions">
      <button class="ui-btn" type="button" onclick={onclose}>{context.t('Close', 'Fermer')}</button>
    </div>
  {:else}
    <p>
      {context.t(
        'A click on an email address in your browser or another app would start a new message here. You can change it later in Settings > Open with.',
        'Un clic sur une adresse de courriel dans votre navigateur ou une autre application commencerait un nouveau message ici. Vous pourrez changer cela plus tard dans Paramètres > Ouvrir avec.',
      )}
    </p>
    <div class="actions">
      <button class="ui-btn" type="button" onclick={notNow}
        >{context.t('Not now', 'Pas maintenant')}</button
      >
      <button class="ui-btn act" type="button" disabled={busy} onclick={makeDefault}>
        {context.t(
          'Make it my default email app',
          'En faire mon application de courriel par défaut',
        )}
      </button>
    </div>
  {/if}
</div>

<style lang="scss">
  .suggest {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 900;
    width: min(380px, calc(100vw - 32px));
    padding: 14px 16px;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    h2 {
      margin: 0 0 6px;
      font-size: 14px;
      color: var(--heading);
    }
    p {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      &.ok {
        color: var(--ok);
      }
    }
  }
  // The main action wears the app's action blue, like "+ New Message" and Send
  // (--color-action), not ui.css's generic primary.
  .act {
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
  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 12px;
  }
</style>
