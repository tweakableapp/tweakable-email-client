<!-- SPDX-License-Identifier: LicenseRef-Tweakable -->
<!-- Copyright (c) Tweakable - https://tweakable.app/license -->

<script lang="ts">
  //============================================================================
  // Root layout. Its jobs:
  //  1. Create the app's shared Context here (getAppContext), seeded with the
  //     server-loaded language (+layout.server.ts), so the titlebar, the page
  //     and the Settings modal all get the same reactive language from the
  //     first render. The language is also reported to the backend client (its
  //     messages come back in it) and to the app's main process, for its native
  //     strings (tray menu, application menu, recovery dialog).
  //  2. Mount the app's OWN custom titlebar (Titlebar.svelte - the window is
  //     frameless, electron/main.cjs). It carries the Assistant button (never
  //     remove it), the Settings gear, and the window controls. The compose
  //     window (/compose) wears it too, titled.
  //  3. Mount the app's OWN Settings modal (AppSettings) once - it also owns
  //     the vault's master-password dialogs. Not in the compose window.
  //  4. Wire the app-window zoom: Ctrl/Cmd + wheel anywhere (that a pane didn't
  //     already claim) zooms the whole window, through the app's own main
  //     process (persisted).
  //  5. Log the page's uncaught errors (the Assistant reads them), and keep a
  //     file dropped outside a drop zone from navigating the window away.
  //============================================================================

  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { getAppContext } from '$lib/common/context.svelte';
  import Titlebar from '$lib/client/Titlebar.svelte';
  import AppSettings from '$lib/client/AppSettings.svelte';
  import RecoveryCard from '$lib/client/RecoveryCard.svelte';
  import { logClient, setBackendLang } from '$lib/client/backend';
  import { composeMode, composeTitle } from '$lib/client/composeTitle';
  // The app's shared look: the starter's primitives + the mail theme (both
  // palettes).
  import '$lib/client/ui.css';
  import '../styles/app.scss';
  import type { LayoutProps } from './$types';

  const { children, data }: LayoutProps = $props();

  /**
   * Seed the shared Context with the server-loaded language on this first call.
   * Reading `data` once to seed is intentional (language is set for the
   * session), so silence the reactivity hint.
   */
  // svelte-ignore state_referenced_locally
  const context = getAppContext(data?.lang);

  // Report the language at load and on every change (Settings > Language):
  // backend messages come back in it, and the main process draws its native
  // strings in it. The page's own lang too: it picks the right glyphs
  // (Japanese, not Chinese, forms of the same characters) and line breaking.
  // Effects run in the browser only; standalone runs have no bridge.
  $effect(() => {
    const lang = context.getCurrentLang();
    document.documentElement.lang = lang;
    setBackendLang(lang);
    window.tweakable?.setLang?.(lang);
  });

  /**
   * The compose window loads the /compose route.
   */
  const isCompose = $derived(page.url.pathname.replace(/\/$/, '') === '/compose');

  /**
   * True while an apply is in progress: the backend restarts + the page reloads
   * (or, for a main-process change, the app relaunches). The core signals the
   * start the moment the user confirms Apply - before the rebuild - so the
   * loading indicator appears immediately.
   */
  let reloading = $state(false);

  onMount(() => {
    const tw = typeof window !== 'undefined' ? window.tweakable : undefined;

    // Tell the main process the app has mounted/hydrated, so its "never became
    // ready" watchdog (electron/main.cjs) knows the page actually came up.
    // Best-effort - standalone runs have no bridge.
    tw?.recovery?.ready?.();

    // An apply started - show ONLY the slim top progress line (see the markup);
    // a failed apply clears it again.
    tw?.lifecycle?.onReloading(() => (reloading = true));
    tw?.lifecycle?.onApplyAborted(() => (reloading = false));

    // The page's own uncaught errors go to the app's output, which the core
    // keeps for the assistant - the most useful thing to have when "something
    // doesn't work well".
    const onError = (e: ErrorEvent) =>
      logClient('error', `uncaught: ${e.message} @ ${e.filename}:${e.lineno}`);
    const onRejection = (e: PromiseRejectionEvent) =>
      logClient('error', `unhandled rejection: ${String(e.reason)}`);
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    // A file dropped where no drop zone handles it would make the window
    // navigate to it: swallow those (the compose editor handles its own image
    // drops first).
    const swallowFileDrop = (e: DragEvent) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault();
    };
    window.addEventListener('dragover', swallowFileDrop);
    window.addEventListener('drop', swallowFileDrop);

    // Ctrl/Cmd + wheel zooms the whole app window. A pane that wants its own
    // zoom (the reading pane's message zoom) handles the event in the capture
    // phase and stops propagation, so this bubble-phase handler only fires for
    // the rest of the window. preventDefault stops Chromium's own ctrl+wheel
    // zoom - we apply a persisted factor in the main process instead.
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      void tw?.win?.zoomBy?.(e.deltaY < 0 ? 0.1 : -0.1);
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      window.removeEventListener('dragover', swallowFileDrop);
      window.removeEventListener('drop', swallowFileDrop);
      window.removeEventListener('wheel', onWheel);
    };
  });
</script>

<div class="app-frame">
  <Titlebar suffix={isCompose ? composeTitle(context, $composeMode) : ''} />
  <div class="app-content">
    <svelte:boundary>
      {@render children()}

      {#snippet failed(error: any)}
        <!-- A client-side render crash in a page component lands here
             (SvelteKit's own +error.svelte only catches load / SSR / navigation
             errors). The Titlebar above sits OUTSIDE this boundary, so its
             Assistant button stays reachable to fix the app or restore a
             version. -->
        <RecoveryCard detail={String((error && (error.stack || error.message)) || error)} />
      {/snippet}
    </svelte:boundary>

    {#if reloading}
      <!-- Apply/restart loading state: ONLY a slim indeterminate line pinned to
           the content's top edge, page left fully visible. The window is not
           restarted for an in-place apply, so no full-screen overlay (it would
           only flash over the page). -->
      <div
        class="app-loading-bar"
        role="status"
        aria-live="polite"
        aria-label={context.t(
          'Updating the app…',
          "Mise à jour de l'application…",
          'App wird aktualisiert…',
          'Actualizando la app…',
          'アプリを更新しています…',
        )}
      ></div>
    {/if}
  </div>
</div>

{#if !isCompose}
  <AppSettings />
{/if}

<style>
  /*
   * Japanese wraps between phrases, not between any two characters (Chromium
   * reads the page's lang, set from the app's language above).
   */
  :global(html:lang(ja) body) {
    word-break: auto-phrase;
  }

  /*
   * The frame owns the viewport: titlebar on top, the page filling the rest.
   * (The page's own root uses height: 100% against .app-content, a real box.)
   */
  .app-frame {
    height: 100dvh;
    width: 100%;
    display: flex;
    flex-direction: column;
  }
  .app-content {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    /*
     * Anchor the loading line to the content area (it sits over the page top,
     * not the titlebar, so the Assistant button stays reachable while an apply
     * is in flight).
     */
    position: relative;
  }

  /*
   * Apply/restart loading indicator: a slim full-width indeterminate bar pinned
   * to the top edge of the content area. The page stays fully visible under it
   * (no dimming overlay) - the window is not restarted for an in-place apply,
   * so the line is enough to say "updating".
   */
  .app-loading-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 3px;
    overflow: hidden;
    background: rgba(194, 84, 44, 0.16);
    z-index: 2001;
  }
  .app-loading-bar::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    width: 40%;
    background: #c2542c;
    animation: app-loading-slide 1.15s ease-in-out infinite;
  }
  @keyframes app-loading-slide {
    from {
      left: -40%;
    }
    to {
      left: 100%;
    }
  }
</style>
