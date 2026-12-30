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
      'E-Mail-Links mit dieser App öffnen?',
      '¿Abrir los enlaces de correo con esta app?',
      'メールリンクをこのアプリで開きますか？',
    )}
  </h2>
  {#if result}
    {@const text = defaultMailStatusText(result)}
    <p class:ok={result.state === 'default'}>
      {#if result.state === 'default'}<span aria-hidden="true">✓</span>{/if}
      {context.t(text.en, text.fr, text.de, text.es, text.ja)}
    </p>
    <div class="actions">
      <button class="ui-btn" type="button" onclick={onclose}
        >{context.t('Close', 'Fermer', 'Schließen', 'Cerrar', '閉じる')}</button
      >
    </div>
  {:else}
    <p>
      {context.t(
        'A click on an email address in your browser or another app would start a new message here. You can change it later in Settings > Open with.',
        'Un clic sur une adresse de courriel dans votre navigateur ou une autre application commencerait un nouveau message ici. Vous pourrez changer cela plus tard dans Paramètres > Ouvrir avec.',
        'Ein Klick auf eine E-Mail-Adresse in deinem Browser oder einer anderen App würde hier eine neue Nachricht beginnen. Du kannst das später unter Einstellungen > Öffnen mit ändern.',
        'Un clic en una dirección de correo en tu navegador o en otra app iniciaría aquí un nuevo mensaje. Puedes cambiarlo más tarde en Ajustes > Abrir con.',
        'ブラウザーやほかのアプリでメールアドレスをクリックすると、ここで新規メッセージが作成されるようになります。あとで「設定 > プログラムから開く」で変更できます。',
      )}
    </p>
    <div class="actions">
      <button class="ui-btn" type="button" onclick={notNow}
        >{context.t('Not now', 'Pas maintenant', 'Nicht jetzt', 'Ahora no', '今はしない')}</button
      >
      <button class="ui-btn act" type="button" disabled={busy} onclick={makeDefault}>
        {context.t(
          'Make it my default email app',
          'En faire mon application de courriel par défaut',
          'Als Standard-E-Mail-App festlegen',
          'Hacerla mi app de correo predeterminada',
          '既定のメールアプリにする',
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
